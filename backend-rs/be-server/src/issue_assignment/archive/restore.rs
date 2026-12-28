// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::config::AuthConfig;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use std::sync::Arc;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
use wegent_project_coordination::loop_tasks::item_access::require_project_item_access_on;

pub(super) fn root_only() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Restore the archived subtree from its root TODO",
    )
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/restore")]
async fn restore_issue(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(issue_page_cache)] issue_page_cache: &IssuePageCache,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    item_id: &str,
    #[auth] principal: TransactionSessionUser,
) -> Result<Value, FastApiError> {
    let mut changes = upstream::Closed::default();
    let result = run(
        mysql,
        async |tx| {
            let actor = session_user_in_transaction(tx, &principal.user_name)
                .await
                .map_err(session_auth_error)?;
            if let Some(project) = find_external_project_on(&mut &mut *tx, item_id)
                .await
                .map_err(assignment_write_error)?
            {
                return Box::pin(upstream::restore(
                    tx,
                    auth_config,
                    &http,
                    item_id,
                    actor.id,
                    project,
                    &mut changes,
                ))
                .await
                .map(|outcome| match outcome {
                    Completion::Commit(value) => Completion::Commit(Outcome::External(value)),
                    Completion::Rollback(value) => Completion::Rollback(Outcome::External(value)),
                });
            }
            local(tx, item_id, actor).await
        },
        FastApiError::internal,
    )
    .await;
    if result.is_ok() {
        changes.invalidate(issue_page_cache)
    } else {
        changes
            .compensate(auth_config, issue_page_cache, &http)
            .await
    }
    match result? {
        Outcome::External(value) => Ok(value),
        Outcome::Local(rows, access, user) => {
            let project = parse_project_id(&access.project.id)?;
            let visibility = project_visibility(&access.project);
            let facts = access.project_facts(project, &visibility);
            let reads = LoopItemReads {
                mysql,
                user_reader: user_reader.as_ref(),
            };
            let items = response_values_many_with_role(
                &reads,
                &rows,
                &user,
                &facts,
                access
                    .role
                    .as_deref()
                    .ok_or_else(HttpError::insufficient_permission)?,
            )
            .await?;
            Ok(serde_json::json!({"items":items}))
        }
    }
}

enum Outcome {
    External(Value),
    Local(
        Vec<wegent_project_coordination::loop_tasks::loop_repository::TaskItemFullRow>,
        Box<ItemReadAccess>,
        Box<UserRow>,
    ),
}

async fn local(
    tx: &mut MysqlTransactionService,
    id: &str,
    user: UserRow,
) -> Result<Completion<Outcome>, FastApiError> {
    let scope: Option<(Option<String>, Option<String>)> = tx
        .fetch_optional(
            "SELECT cloud_project_id,parent_id FROM loop_items WHERE id=? AND resource_type='task'",
            (id,),
        )
        .await
        .map_err(assignment_write_error)?;
    let (project_id, parent) = scope.ok_or_else(HttpError::todo_not_found)?;
    let parent = parent.filter(|s| !s.is_empty());
    // Only a parent in the same project can own this archive operation.
    let parent_at = if let Some(parent) = parent.as_deref() {
        let row: Option<(Option<chrono::NaiveDateTime>,)> = tx
            .fetch_optional(
                "SELECT deleted_at FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='task' FOR UPDATE",
                (parent, project_id.as_deref()),
            )
            .await
            .map_err(assignment_write_error)?;
        row.and_then(|r| r.0)
    } else {
        None
    };
    let row:MysqlRow=tx.fetch_optional(format!("SELECT {CLOUD_CONTEXT_COLUMNS},IF({LIVE},NULL,deleted_at) AS archived FROM loop_items WHERE id=? AND resource_type='task' FOR UPDATE"),(id,)).await.map_err(assignment_write_error)?.ok_or_else(HttpError::todo_not_found)?;
    let archived: Option<chrono::NaiveDateTime> =
        row.get("archived").map_err(assignment_write_error)?;
    let root = repository::item_from_row(row).map_err(assignment_write_error)?;
    let access = repository::require_access(&mut &mut *tx, &root, user.id, None).await?;
    if !access.can_assign() || access.provider() != "local" {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    let at = archived
        .ok_or_else(|| FastApiError::detail(StatusCode::CONFLICT, "TODO is not archived"))?;
    if project_id.as_deref() != Some(root.entity.cloud_project_id.as_str())
        || root.entity.parent_id.as_deref().filter(|s| !s.is_empty()) != parent.as_deref()
    {
        return Err(repository::conflict());
    }
    if parent_at == Some(at) {
        return Err(root_only());
    }
    let project = parse_project_id(&root.entity.cloud_project_id)?;
    let mut rows = vec![root.entity];
    let mut seen = BTreeSet::from([quote(id)]);
    let mut parents = vec![quote(id)];
    while !parents.is_empty() {
        let children:Vec<MysqlRow>=tx.fetch_all(format!("SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE {} AND parent_id IN ({}) AND resource_type='task' AND deleted_at=? ORDER BY id FOR UPDATE",project_scope(project),parents.join(",")),(at,)).await.map_err(assignment_write_error)?;
        parents.clear();
        for row in children {
            let item = repository::item_from_row(row).map_err(assignment_write_error)?;
            let key = quote(&item.entity.id);
            if !seen.insert(key.clone()) {
                return Err(repository::conflict());
            }
            let child = require_project_item_access_on(
                &mut &mut *tx,
                &item.entity.id,
                project,
                item.metadata["security_level"].as_str(),
                user.id,
                access.role.as_deref(),
                Some(&access.project),
            )
            .await?;
            if !child.can_assign() {
                return Err(HttpError::insufficient_permission().into_fastapi());
            }
            parents.push(key);
            rows.push(item.entity);
        }
    }
    let ids = seen.into_iter().collect::<Vec<_>>().join(",");
    tx.execute(format!("UPDATE loop_items SET deleted_at=NULL,version=version+1,updated_at=now() WHERE id IN ({ids}) AND deleted_at=?"),(at,)).await.map_err(assignment_write_error)?;
    for row in &mut rows {
        row.version += 1;
    }
    Ok(Completion::Commit(Outcome::Local(
        rows,
        Box::new(access),
        Box::new(user),
    )))
}
