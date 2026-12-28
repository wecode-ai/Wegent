// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Python-compatible local rows for authorized external Issue binding flows.

use brz_mysql::{MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::json;
use wegent_project_coordination::loop_tasks::loop_columns::TASK_ITEM_COLUMNS;

use wegent_http_compat::FastApiError;
use wegent_project_coordination::{project_issues::IssueStore, project_store as store};

use crate::issue_access::visible_provider_issue;
use wegent_project_coordination::loop_tasks::item_access::{
    assignment_error as internal, require_cloud_project_role,
};
use wegent_project_coordination::loop_tasks::loop_repository::LoopItemRepository;

#[derive(Clone, Copy)]
pub(super) enum Projection {
    Active,
    Item,
}

pub(super) async fn ensure(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    item_id: &str,
    user_id: i32,
    projection: Projection,
) -> Result<Option<MysqlRow>, FastApiError> {
    let stored = issues
        .mysql
        .with_transaction(async |tx| load(tx, item_id, false, projection).await)
        .await
        .map_err(internal)?;
    if let Some(row) = stored {
        // A deleted task still owns its ID and must not be recreated.
        return active_item(row).map_err(internal);
    }
    let Some(project) = LoopItemRepository::new(issues.mysql)
        .find_external_project(item_id)
        .await
        .map_err(internal)?
    else {
        return Ok(None);
    };
    create(issues, http, &project.id, item_id, user_id, projection).await
}

async fn load(
    tx: &mut impl MysqlTransaction,
    item_id: &str,
    locked: bool,
    projection: Projection,
) -> MysqlResult<Option<MysqlRow>> {
    let lock = if locked { " FOR UPDATE" } else { "" };
    let columns = match projection {
        Projection::Active => "id",
        Projection::Item => TASK_ITEM_COLUMNS,
    };
    tx.fetch_optional(
        format!(
            "SELECT {columns}, {} AS active FROM loop_items \
             WHERE id=? AND resource_type='task'{lock}",
            store::LIVE
        ),
        (item_id,),
    )
    .await
}

fn active_item(row: MysqlRow) -> MysqlResult<Option<MysqlRow>> {
    if row.get_required::<i64>("active")? == 0 {
        return Ok(None);
    }
    Ok(Some(row))
}

async fn create(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    projection: Projection,
) -> Result<Option<MysqlRow>, FastApiError> {
    let access = require_cloud_project_role(issues.mysql, project_id, user_id).await?;
    let (issue, response) = visible_provider_issue(issues, http, &access, item_id, user_id).await?;
    let description = issue.description(&access.project.task_provider());
    let item = response.into_loop_items();
    let values = json!({
        "id": item.id,
        "cloud_project_id": item.cloud_project_id,
        "parent_id": item.parent_id,
        "title": item.title,
        "description": description,
        "sequence_number": item.sequence_number,
        "created_by_user_id": item.created_by_user_id,
        "assignee_user_id": item.assignee_user_id,
        "status": item.status,
        "priority": item.priority,
        "sort_order": item.sort_order,
        "metadata": {"tags": item.tags, "external_shadow": true},
        "version": item.version,
    });
    issues
        .mysql
        .with_transaction(async |transaction| {
            // The unique Issue id serializes concurrent first readers. Keep
            // the winning row's content, metadata and version on a replay.
            store::insert_once(transaction, "task", values).await?;
            // A concurrent insert may win after schema discovery opened a snapshot.
            // Read the current row already locked by the upsert.
            let row = load(transaction, item_id, true, projection)
                .await?
                .ok_or(brz_mysql::MysqlError::RowNotFound)?;
            active_item(row)
        })
        .await
        .map_err(internal)
}
