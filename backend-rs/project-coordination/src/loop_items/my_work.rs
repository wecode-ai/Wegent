//! Personal work across accessible projects, ordered before projecting provider rows.
mod external;
mod query;

use super::response::LoopItemResponse;
use crate::{
    ProjectState,
    auth::SessionUser,
    board_snapshot::{
        bindings::{BindingResponse, binding_response},
        repository::{BindingRow, ProjectAccess, ProjectRow},
    },
    cloud_projects::{LOOP_ITEMS_COLUMNS, role_for_priority, work_projects_statement},
    http_compat::FastApiError,
    loop_tasks::{
        assignment_events::active_events,
        http_error::HttpError,
        item_response::{
            ProjectFacts, personal_work_views, response_values_for_invited_item,
            utc_datetime_string,
        },
        loop_repository::{CommentRow, LoopItemRepository, TaskItemFullRow},
    },
};
use brz_mysql::{FromMysqlRow, Mysql, MysqlRow};
use query::{Cursor, Query};
use serde::Serialize;
use wegent_backend_persistence::sql_support::quote_sql_literal;

#[derive(Serialize)]
struct Page {
    items: Vec<WorkItem>,
    next_cursor: Option<String>,
}
#[derive(Serialize)]
struct WorkItem {
    #[serde(flatten)]
    issue: LoopItemResponse,
    attention_order: Option<(u8, u8, String)>,
    project_key: String,
    project_name: String,
    has_active_task: bool,
    task_bindings: Vec<BindingResponse>,
    assignment_context: Option<Assignment>,
}
#[derive(Serialize)]
struct Assignment {
    body: String,
    created_by_user_name: Option<String>,
    created_at: Option<String>,
}

async fn projects(mysql: &impl Mysql, user: i32) -> Result<Vec<ProjectAccess>, HttpError> {
    let rows: Vec<MysqlRow> = mysql
        .fetch_all(work_projects_statement(user), ())
        .await
        .map_err(HttpError::internal)?;
    rows.into_iter()
        .map(|row| {
            let priority = row
                .get_required("anon_3_priority")
                .map_err(HttpError::internal)?;
            Ok(ProjectAccess {
                role: role_for_priority(priority)
                    .ok_or_else(HttpError::internal_detail)?
                    .into(),
                workspace_id: row.get("anon_1").map_err(HttpError::internal)?,
                project: ProjectRow::from_mysql_row(row).map_err(HttpError::internal)?,
            })
        })
        .collect()
}

async fn bindings(
    mysql: &impl Mysql,
    user: i32,
    ids: &[String],
) -> Result<Vec<BindingRow>, HttpError> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let list = ids
        .iter()
        .map(|id| quote_sql_literal(id))
        .collect::<Vec<_>>()
        .join(", ");
    mysql.fetch_all(format!("SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \nWHERE loop_items.loop_item_id IN ({list}) AND loop_items.task_user_id = {user} AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND (loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items.resource_type IN ('execution')"),()).await.map_err(HttpError::internal)
}

// MySQL returns the CASE expressions as signed BIGINT. Keep the compact
// cursor contract and reject out-of-range values instead of truncating.
fn attention_keys(row: &MysqlRow) -> Result<[u8; 2], HttpError> {
    let key = |column: &str| {
        let value: i64 = row.get_required(column).map_err(HttpError::internal)?;
        u8::try_from(value).map_err(|_| HttpError::internal_detail())
    };
    Ok([key("attention_rank")?, key("attention_priority")?])
}

#[brz_http_server::get("/api/v1/cloud-work-items/my-work",group=project_coordination)]
async fn list_my_work(
    #[inject(state)] state: &ProjectState,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<Query>,
) -> Result<Page, FastApiError> {
    my_work_page(state, http, user, query).await
}

async fn my_work_page(
    state: &ProjectState,
    http: brz_http::RequestHttp<'_>,
    user: SessionUser,
    query: brz_http_server::Query<Query>,
) -> Result<Page, FastApiError> {
    let before = query.validate(user.id)?;
    let access = if query.unlinked == Some(true) {
        vec![]
    } else {
        let projects = projects(&state.mysql, user.id).await?;
        if projects.is_empty() && matches!(query.scope.as_deref(), Some("created" | "assigned")) {
            return Ok(Page {
                items: vec![],
                next_cursor: None,
            });
        }
        projects
    };
    let project_ids = access
        .iter()
        .map(|p| p.project.id.as_str())
        .collect::<Vec<_>>();
    let rows: Vec<MysqlRow> = state
        .mysql
        .fetch_all(query.sql(user.id, &project_ids, before.as_ref()), ())
        .await
        .map_err(HttpError::internal)?;
    let more = rows.len() > query.limit();
    let mut keys = Vec::new();
    let mut tasks = Vec::new();
    for row in rows.into_iter().take(query.limit()) {
        let sorted = query.order() != "recent";
        keys.push(Cursor {
            v: 1,
            user_id: user.id,
            updated_at: row
                .get_required("cursor_updated_at")
                .map_err(HttpError::internal)?,
            id: row
                .get_required("loop_items_id")
                .map_err(HttpError::internal)?,
            attention: sorted.then(|| attention_keys(&row)).transpose()?,
            order: sorted.then(|| query.order().into()),
        });
        tasks.push(TaskItemFullRow::from_mysql_row(row).map_err(HttpError::internal)?);
    }
    let next_cursor = keys.last().filter(|_| more).map(Cursor::encode);
    let ids = tasks.iter().map(|t| t.id.clone()).collect::<Vec<_>>();
    let links = bindings(&state.mysql, user.id, &ids).await?;
    let repo = LoopItemRepository::new(&state.mysql);
    let comments = repo
        .list_assignment_comments_for_items(&ids)
        .await
        .map_err(HttpError::internal)?;
    let target = user.id.to_string();
    let personal = ids
        .iter()
        .map(|id| {
            active_events(comments.get(id)?.as_slice())
                .into_iter()
                .filter(|event| {
                    event.metadata.target_type.as_deref() == Some("human")
                        && event.metadata.target_id.as_ref() == Some(&target)
                })
                .max_by_key(|event| event.comment.created_at)
                .map(|event| event.comment)
        })
        .collect::<Vec<_>>();
    let authors = personal
        .iter()
        .flatten()
        .filter_map(|c| c.created_by_user_id.map(i64::from))
        .collect::<brz_collections::BrzHashSet<i64>>()
        .into_iter()
        .map(|id| id as i32)
        .collect::<Vec<_>>();
    let names = repo
        .list_user_names(&authors)
        .await
        .map_err(HttpError::internal)?;
    let views = project_tasks(state, &http, &user, &access, tasks, &comments).await?;
    let mut items = vec![];
    for ((key, comment), view) in keys.into_iter().zip(personal).zip(views) {
        let Some(issue) = view else { continue };
        let project = access
            .iter()
            .find(|g| g.project.id == issue.cloud_project_id)
            .map(|g| &g.project);

        let task_bindings = links
            .iter()
            .filter(|l| l.loop_item_id.as_ref() == Some(&key.id))
            .map(binding_response)
            .collect::<Vec<_>>();
        items.push(WorkItem {
            issue,
            attention_order: key.attention.and_then(|[r, p]| {
                Some((
                    r,
                    p,
                    utc_datetime_string(key.timestamp())?.replace('Z', "+00:00"),
                ))
            }),
            project_key: project
                .and_then(|p| p.project_key.clone())
                .unwrap_or_default(),
            project_name: project.and_then(|p| p.name.clone()).unwrap_or_default(),
            has_active_task: !task_bindings.is_empty(),
            task_bindings,
            assignment_context: comment.map(|c| Assignment {
                body: c.description.clone().unwrap_or_default(),
                created_by_user_name: names
                    .iter()
                    .find(|n| Some(n.id) == c.created_by_user_id.map(i64::from))
                    .map(|n| n.user_name.clone()),
                created_at: utc_datetime_string(c.created_at),
            }),
        });
    }
    Ok(Page { items, next_cursor })
}

/// Batch local projections by project while preserving the database order, including
/// gaps when a provider cannot resolve one of its issue pointers.
async fn project_tasks(
    state: &ProjectState,
    http: &brz_http::RequestHttp<'_>,
    user: &SessionUser,
    access: &[ProjectAccess],
    tasks: Vec<TaskItemFullRow>,
    comments: &std::collections::HashMap<String, Vec<CommentRow>>,
) -> Result<Vec<Option<LoopItemResponse>>, FastApiError> {
    let mut views = Vec::with_capacity(tasks.len());
    let mut pointers = Vec::new();
    let mut local = Vec::new();
    let mut positions = Vec::new();
    for (position, task) in tasks.into_iter().enumerate() {
        views.push(None);
        if external::is_pointer(&task) {
            pointers.push((position, task));
            continue;
        }
        if access.iter().any(|g| g.project.id == task.cloud_project_id) {
            positions.push(position);
            local.push(task);
        } else {
            let facts = ProjectFacts {
                number: task.cloud_project_id.parse().unwrap_or_default(),
                visibility: "",
                provider_is_local: true,
                default_issue_security: "open",
            };
            views[position] = Some(
                response_values_for_invited_item(&state.loop_item_reads(), &task, &user.0, &facts)
                    .await?,
            );
        }
    }
    let projected =
        personal_work_views(&state.loop_item_reads(), &local, &user.0, access, comments).await?;
    for (position, issue) in positions.into_iter().zip(projected) {
        views[position] = Some(issue);
    }
    external::project(state, http, user, pointers, &mut views).await?;
    Ok(views)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn signed_attention_expressions_decode_without_wrapping() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let fixture = MysqlRows::start_results(|_| {
            let row = |n| {
                vec![
                    ("attention_rank", Cell::I64(n)),
                    ("attention_priority", Cell::I64(4)),
                ]
            };
            (row(0), vec![row(1), row(-1), row(256)])
        })
        .await;
        let rows: Vec<MysqlRow> = fixture.mysql.fetch_all("SELECT 1", ()).await.unwrap();
        assert_eq!(attention_keys(&rows[0]).ok(), Some([1, 4]));
        assert!(attention_keys(&rows[1]).is_err());
        assert!(attention_keys(&rows[2]).is_err());
    }

    #[test]
    fn projects_preserve_all_active_grants() {
        let sql = work_projects_statement(8);
        assert!(!sql.contains("LIMIT 1"));
        assert!(!sql.contains("approved' AND resource_members.resource_id = "));
        assert!(sql.contains("users.id = 8 AND users.is_active IS true"));
        assert!(sql.contains("CAST(resource_members.resource_id AS BINARY)"));
    }

    #[test]
    fn attention_uses_a_distinct_execution_alias_after_activity_aggregates() {
        let query = Query {
            order: Some("attention".into()),
            scope: Some("assigned".into()),
            ..Default::default()
        };
        let sql = query.sql(8, &["9"], None);
        assert_eq!(
            sql.matches("max(loop_item_executions.id) AS max_3").count(),
            2
        );
        assert!(sql.contains(r#"'$.\"runtime_selection\"'"#));
    }

    #[test]
    fn participants_without_project_membership_can_only_see_manual_invitations() {
        let mut query = Query::default();
        let sql = query.sql(8, &[], None);
        assert!(sql.contains("grant_row.source = 'manual'"));
        assert!(sql.contains("issue.id = loop_items.id"));
        assert!(!sql.contains("IN ()"));
        query.scope = Some("assigned".into());
        assert!(!query.sql(8, &["1"], None).contains("grant_row"));
    }

    #[test]
    fn first_page_checks_participation_and_looks_ahead() {
        let query = Query {
            include_completed: Some(false),
            ..Default::default()
        };
        let sql = query.sql(8, &["9", "7"], None);
        assert!(sql.contains("cloud_project_id IN ('9', '7')"));
        assert!(sql.contains("loop_items.task_user_id = 8"));
        assert!(sql.contains("status NOT IN ('completed', 'cancelled')"));
        assert!(sql.ends_with(
            "CAST(loop_items.updated_at AS CHAR) DESC, loop_items.id DESC \n LIMIT 101"
        ));
        assert_eq!(
            serde_json::to_string(&Page {
                items: vec![],
                next_cursor: None
            })
            .unwrap(),
            r#"{"items":[],"next_cursor":null}"#
        );
    }

    #[test]
    fn cursor_bound_to_user_and_sort_order() {
        let cursor = Cursor {
            v: 1,
            user_id: 5,
            id: "abc".into(),
            updated_at: "2026-04-01 12:00:00.123456".into(),
            attention: Some([1, 2]),
            order: Some("assignment".into()),
        };
        let mut q = Query {
            cursor: Some(cursor.encode()),
            order: cursor.order.clone(),
            ..Default::default()
        };
        assert!(q.validate(6).is_err());
        let before = q.validate(5).unwrap().unwrap();
        assert!(
            q.sql(5, &["1"], Some(&before))
                .contains(" > '2026-04-01 12:00:00.123456'")
        );
        q.order = None;
        assert!(q.validate(5).is_err());
    }

    #[test]
    fn unlinked_items_allow_only_creator_or_collaborator() {
        let q = Query {
            unlinked: Some(true),
            archived: Some(true),
            ..Default::default()
        };
        let sql = q.sql(2, &[], None);
        assert!(sql.contains("cloud_project_id IS NULL"));
        assert!(sql.contains("loop_items.user_id = 2"));
        assert!(!sql.contains("task_user_id = 2"));
        assert!(sql.contains("false) = true"));
    }
}
