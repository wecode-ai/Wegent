// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::{Map, Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_project_coordination::{
    cloud_projects::{ProjectAccessRow, role_for_priority},
    loop_tasks::{
        http_error::HttpError,
        item_access::{ItemReadAccess, require_project_item_access_on},
        loop_columns::CLOUD_CONTEXT_COLUMNS,
        loop_repository::TaskItemFullRow,
    },
};

use crate::{
    background_jobs::project::{assignments, groups, store},
    http_compat::FastApiError,
    issue_write_schema::{LoopNodeSchema, json_literal},
    project_activity_comments::project_access_details_on,
};

pub(crate) struct Item {
    pub(crate) entity: TaskItemFullRow,
    pub(super) name: Option<String>,
    pub(super) metadata: Value,
}

fn select_item(item: &str, locked: bool) -> String {
    let item = quote_sql_literal(item);
    let lock = if locked { " FOR UPDATE" } else { "" };
    format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {item} AND (loop_items.deleted_at IS NULL OR \
         loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('task') \n LIMIT 1{lock}"
    )
}

pub(crate) async fn item_on(
    query: &mut impl MysqlExecutor,
    item_id: &str,
    locked: bool,
) -> MysqlResult<Option<Item>> {
    let row: Option<MysqlRow> = query
        .fetch_optional(select_item(item_id, locked), ())
        .await?;
    row.map(item_from_row).transpose()
}

pub(super) fn item_from_row(row: MysqlRow) -> MysqlResult<Item> {
    let metadata: Option<Json<Value>> = row.get("loop_items_metadata")?;
    let name = row.get("loop_items_name")?;
    Ok(Item {
        entity: TaskItemFullRow::from_mysql_row(row)?,
        name,
        metadata: metadata.map_or_else(|| json!({}), |metadata| metadata.0),
    })
}

pub(crate) async fn require_access(
    query: &mut impl MysqlExecutor,
    item: &Item,
    actor: i32,
    earlier_access: Option<&ItemReadAccess>,
) -> Result<ItemReadAccess, HttpError> {
    require_issue_access(
        query,
        &item.entity.cloud_project_id,
        &item.entity.id,
        item.metadata["security_level"].as_str(),
        actor,
        earlier_access,
    )
    .await
}

pub(super) async fn require_issue_access(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    issue_id: &str,
    security_level: Option<&str>,
    actor: i32,
    earlier_access: Option<&ItemReadAccess>,
) -> Result<ItemReadAccess, HttpError> {
    let project: i64 = project_id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;
    let access = project_access_details_on(query, project, actor)
        .await
        .map_err(HttpError::internal)?;
    let role = access
        .as_ref()
        .map(|ProjectAccessRow { priority, .. }| {
            role_for_priority(*priority).ok_or_else(HttpError::internal_detail)
        })
        .transpose()?;
    let loaded = access.map(ProjectAccessRow::into_entity);
    require_project_item_access_on(
        query,
        issue_id,
        project,
        security_level,
        actor,
        role,
        earlier_access
            .filter(|previous| previous.project.id == project_id)
            .map(|previous| &previous.project)
            .or(loaded.as_ref()),
    )
    .await
}

pub(crate) async fn refresh_on(
    query: &mut impl MysqlExecutor,
    item_id: &str,
) -> MysqlResult<TaskItemFullRow> {
    let item_id = quote_sql_literal(item_id);
    let row: MysqlRow = query
        .fetch_optional(
            format!(
                "SELECT {} \nFROM loop_items \n\
                 WHERE loop_items.id = {item_id} AND loop_items.resource_type IN ('task')",
                wegent_project_coordination::cloud_projects::entity_columns()
            ),
            (),
        )
        .await?
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    Ok(TaskItemFullRow {
        id: row.get_required("id")?,
        cloud_project_id: row.get("cloud_project_id")?.unwrap_or_default(),
        sort_order: row.get_required("sort_order")?,
        version: row.get_required("version")?,
        parent_id: row.get("parent_id")?,
        title: row.get("title")?,
        description: row.get("description")?,
        sequence_number: row.get("sequence_number")?,
        status: row.get("status")?,
        priority: row.get("priority")?,
        start_at: row.get("start_at")?,
        due_at: row.get("due_at")?,
        created_by_user_id: row.get("created_by_user_id")?,
        assignee_user_id: row.get("assignee_user_id")?,
        assignee_agent_id: row.get("assignee_agent_id")?,
        assignee_team_id: row.get("assignee_team_id")?,
        current_delivery_id: row.get("current_delivery_id")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        completed_at: row.get("completed_at")?,
        metadata: row.get("metadata")?,
    })
}

pub(crate) async fn user_by_id(
    tx: &mut brz_mysql::MysqlTransactionService,
    id: i32,
) -> MysqlResult<Option<wegent_identity::auth::UserRow>> {
    tx.fetch_optional(
        format!(
            "SELECT {} \nFROM users \nWHERE users.id = {id}",
            wegent_identity::user_reader::users_projection()
        ),
        (),
    )
    .await
}

pub(crate) async fn active_assignee(
    tx: &mut brz_mysql::MysqlTransactionService,
    id: i32,
) -> MysqlResult<Option<User>> {
    tx.fetch_optional(
        "SELECT user_name, preferences FROM users WHERE id = ? AND is_active IS true",
        (id,),
    )
    .await
}

#[derive(FromMysqlRow)]
pub(crate) struct User {
    pub(crate) user_name: String,
    pub(crate) preferences: Option<String>,
}

pub(super) struct AssignmentProjection<'a> {
    pub(super) initial: bool,
    pub(super) user: Option<i32>,
    pub(super) agent: &'a str,
    pub(super) team: Option<i32>,
}

pub(super) async fn advance_metadata(
    metadata: &mut Value,
    actor: i32,
    (kind, id, name): (&str, &str, &str),
    redeliver: bool,
) -> MysqlResult<()> {
    if !metadata.is_object() {
        *metadata = json!({});
    }
    assignments::history_at(
        metadata,
        i64::from(actor),
        kind,
        id,
        name,
        chrono::Utc::now().naive_utc(),
    );
    if redeliver
        && let Some(last) = metadata["assignment_history"]
            .as_array_mut()
            .and_then(|entries| entries.last_mut())
    {
        last["action"] = json!("reassign");
        last["redeliver"] = json!(true);
    }
    advance_revision(metadata, actor);
    Ok(())
}

pub(super) fn advance_revision(metadata: &mut Value, actor: i32) {
    let revision = metadata["content_revision"]
        .as_i64()
        .filter(|value| *value >= 1)
        .unwrap_or(1)
        .saturating_add(1);
    metadata["content_revision"] = json!(revision);
    ensure_read_cursor(metadata, actor, revision);
}

fn ensure_read_cursor(metadata: &mut Value, actor: i32, revision: i64) {
    if !metadata["read_revisions"].is_object() {
        metadata["read_revisions"] = json!(Map::new());
    }
    if let Some(reads) = metadata["read_revisions"].as_object_mut() {
        reads.insert(actor.to_string(), json!(revision));
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn update_on(
    tx: &mut brz_mysql::MysqlTransactionService,
    schema: &LoopNodeSchema,
    item: &Item,
    metadata: &Value,
    assignee: AssignmentProjection<'_>,
    sort_order: Option<i64>,
    status: Option<&str>,
    keep_dispatch: Option<i64>,
) -> MysqlResult<bool> {
    groups::replace_dispatch_on(
        tx,
        &item.entity.cloud_project_id,
        &item.entity.id,
        &item.metadata,
        None,
        keep_dispatch,
    )
    .await?;
    let user = assignee.user.map_or_else(
        || schema.unset("assignee_user_id", "0").into(),
        |id| id.to_string(),
    );
    let team = assignee.team.map_or_else(
        || schema.unset("assignee_team_id", "0").into(),
        |id| id.to_string(),
    );
    let agent = quote_sql_literal(assignee.agent);
    let metadata = json_literal(metadata);
    let item_id = quote_sql_literal(&item.entity.id);
    let version = item.entity.version;
    let mut set = format!("assignee_user_id={user}");
    if let Some(status) = status {
        set.push_str(&format!(", status={}", quote_sql_literal(status)));
    }
    if let Some(sort_order) = sort_order {
        set.push_str(&format!(", sort_order={sort_order}"));
    }
    set.push_str(&format!(
        ", assignee_agent_id={agent}, assignee_team_id={team}, metadata={metadata}"
    ));
    if !assignee.initial {
        set.push_str(", version=(loop_items.version + 1), updated_at=now()");
    }
    if status.is_some() {
        let completed_at = schema.unset(
            "completed_at",
            wegent_project_coordination::loop_node_storage::MYSQL_UNSET_DATETIME_SQL,
        );
        set.push_str(&format!(", completed_at={completed_at}"));
    }
    let result = tx
        .execute(
            format!(
                "UPDATE loop_items SET {set} WHERE loop_items.id = {item_id} \
                 AND loop_items.version = {version} AND loop_items.resource_type IN ('task')"
            ),
            (),
        )
        .await?;
    Ok(result.rows_affected == 1)
}

pub(super) fn conflict() -> FastApiError {
    FastApiError::detail(brz_http_server::StatusCode::CONFLICT, "TODO changed")
}

pub(super) async fn project_node(
    q: &mut impl MysqlExecutor,
    project: &str,
) -> MysqlResult<store::Node> {
    store::get_on(q, "project", project)
        .await?
        .ok_or(brz_mysql::MysqlError::RowNotFound)
}
