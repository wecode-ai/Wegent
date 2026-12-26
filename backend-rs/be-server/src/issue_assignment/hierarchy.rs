// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A parent link changes only the child. The parent keeps its own access policy.
use super::{FastApiError, assignment_write_error, patch::fields::reject, repository};
use brz_mysql::{
    FromMysqlRow, MysqlError, MysqlExecutor, MysqlTransaction, MysqlTransactionService,
};
use wegent_project_coordination::{loop_tasks::item_access::item_security, project_store::LIVE};

#[derive(FromMysqlRow)]
struct Parent {
    id: String,
    project: String,
    ancestor: Option<String>,
    security: Option<String>,
}

fn unavailable() -> FastApiError {
    // Match the existing validation response without disclosing hidden parent IDs.
    reject("Parent TODO not found")
}

fn lock_error(error: MysqlError) -> FastApiError {
    if error.database_code() == Some(3572) {
        // A simultaneous move holds a conflicting lock on this path.
        repository::conflict()
    } else {
        assignment_write_error(error)
    }
}

/// Scoped native operations cannot refer to another project's Issue. GitHub
/// and GitLab resolve parent markers themselves, even without a local shadow.
pub(crate) async fn require_scope(
    query: &mut impl MysqlExecutor,
    project: &str,
    parent: Option<&str>,
) -> Result<(), FastApiError> {
    if let Some(parent) = parent {
        let row: Option<(String,)> = query
            .fetch_optional(
                "SELECT p.id FROM loop_items p WHERE p.id=? AND p.resource_type='project'
                 AND (JSON_UNQUOTE(JSON_EXTRACT(p.metadata,'$.task_provider')) IN ('github','gitlab')
                   OR EXISTS (SELECT 1 FROM loop_items i WHERE i.id=? AND i.resource_type='task'
                              AND i.cloud_project_id=p.id))",
                (project, parent),
            )
            .await
            .map_err(assignment_write_error)?;
        if row.is_none() {
            return Err(unavailable());
        }
    }
    Ok(())
}

/// Moving an existing child must fail fast when another move locks its path.
pub(crate) async fn require_parent(
    tx: &mut MysqlTransactionService,
    actor: i32,
    id: &str,
    child: Option<&str>,
) -> Result<&'static str, FastApiError> {
    if child == Some(id) {
        return Err(reject("TODO cannot be its own parent"));
    }
    let parent = lock_parent(tx, id, true).await.map_err(lock_error)?;
    validate_parent(tx, actor, id, child, parent).await
}

/// A new child holds no child lock. Wait for the current parent and propagate
/// database errors to the creation transaction's deadlock handler.
pub(crate) async fn creation_parent(
    tx: &mut MysqlTransactionService,
    actor: i32,
    id: &str,
) -> brz_mysql::MysqlResult<Result<&'static str, FastApiError>> {
    let parent = lock_parent(tx, id, false).await?;
    Ok(validate_parent(tx, actor, id, None, parent).await)
}

async fn lock_parent(
    tx: &mut MysqlTransactionService,
    id: &str,
    nowait: bool,
) -> brz_mysql::MysqlResult<Option<Parent>> {
    let wait_policy = if nowait { " NOWAIT" } else { "" };
    tx.fetch_optional(
        format!(
            "SELECT id, cloud_project_id AS project, NULLIF(parent_id,'') AS ancestor,
                 CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.security_level'))
                   AS CHAR CHARACTER SET utf8mb4) AS security
                 FROM loop_items WHERE id=? AND resource_type='task' AND {LIVE}
                 AND cloud_project_id<>'' FOR SHARE{wait_policy}"
        ),
        (id,),
    )
    .await
}

async fn validate_parent(
    tx: &mut MysqlTransactionService,
    actor: i32,
    id: &str,
    child: Option<&str>,
    parent: Option<Parent>,
) -> Result<&'static str, FastApiError> {
    let parent = parent.ok_or_else(unavailable)?;
    if parent.id != id {
        return Err(unavailable());
    }
    let access = repository::require_issue_access(
        &mut &mut *tx,
        &parent.project,
        id,
        parent.security.as_deref(),
        actor,
        None,
    )
    .await
    .map_err(|error| {
        let error = error.into_fastapi();
        if error.status().is_server_error() {
            error
        } else {
            unavailable()
        }
    })?;
    if access.provider() != "local" {
        return Err(unavailable());
    }
    if let (Some(child), Some(ancestor)) = (child, parent.ancestor) {
        require_acyclic(tx, &ancestor, child).await?;
    }
    Ok(item_security(parent.security.as_deref(), &access.project))
}

// Each recursive step follows a primary key. Both terms use current locking reads,
// so an older transaction snapshot cannot hide a concurrent change. UNION DISTINCT
// bounds the walk by distinct ancestors, so only this statement can use MySQL's
// maximum recursion depth. Stop at the child before locking its old parent chain.
async fn require_acyclic(
    tx: &mut MysqlTransactionService,
    ancestor: &str,
    child: &str,
) -> Result<(), FastApiError> {
    let (valid,): (i64,) = tx.fetch_one(
        "WITH RECURSIVE ancestors AS (
           (SELECT id,parent_id FROM loop_items WHERE id=? AND resource_type='task' FOR SHARE NOWAIT)
           UNION DISTINCT
           (SELECT i.id,i.parent_id FROM ancestors a STRAIGHT_JOIN loop_items i
            ON a.id<>? AND i.id=a.parent_id AND i.resource_type='task' FOR SHARE NOWAIT)
         )
         SELECT /*+ SET_VAR(cte_max_recursion_depth=4294967295) */
           CAST(COALESCE(MAX(id=?)=0 AND MAX(COALESCE(parent_id,'')='')=1,0) AS SIGNED) FROM ancestors",
        (ancestor, child, child),
    ).await.map_err(lock_error)?;
    if valid == 0 {
        return Err(reject("TODO hierarchy cannot contain a cycle"));
    }
    Ok(())
}
