// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{Deserialize, Serialize};
use crate::http_compat::FastApiError;
use crate::permissions::EntityResolvers;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::Value;
use std::sync::Arc;
use wegent_execution_knowledge::{
    bound_knowledge::task_member, knowledge::AclContextSource,
    knowledge_access::knowledge_access_error,
    task_default_knowledge_bases::resolve_task_default_knowledge_bases,
};
use wegent_task_store::projection::task_column;

#[derive(Deserialize)]
struct Viewer {
    task_id: i64,
    user_id: i64,
    knowledge_base_id: Option<i64>,
}

#[derive(Serialize)]
struct Defaults {
    ids: Vec<i64>,
}

#[brz_http_server::post("/uds/tasks/default-knowledge", group = ipc, access = public)]
async fn defaults(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Viewer,
) -> Result<Defaults, FastApiError> {
    let acl = AclContextSource::new(mysql, resolvers, redis.as_ref());
    let result = resolve_task_default_knowledge_bases(
        &acl,
        task_store.as_ref(),
        input.task_id,
        input.user_id,
        input.knowledge_base_id,
    )
    .await
    .map_err(knowledge_access_error)?;
    Ok(Defaults {
        ids: result.map(|(_, ids)| ids).unwrap_or_default(),
    })
}

fn failed(error: brz_mysql::MysqlError) -> super::ApiError {
    tracing::error!(%error,"task lookup failed");
    super::ApiError::new(
        super::StatusCode::INTERNAL_SERVER_ERROR,
        "task lookup failed",
    )
}

#[derive(Serialize)]
struct Membership {
    member: bool,
}

#[brz_http_server::post("/uds/tasks/member", group = ipc, access = public)]
async fn member(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Viewer,
) -> super::ApiResult<Membership> {
    Ok(Membership {
        member: task_member(mysql, task_store.as_ref(), input.task_id, input.user_id)
            .await
            .map_err(failed)?,
    })
}

#[derive(Deserialize)]
struct Subtask {
    subtask_id: i64,
}
#[derive(Serialize)]
struct Parent {
    task_id: Option<i64>,
}

#[brz_http_server::post("/uds/tasks/parent", group = ipc, access = public)]
async fn parent(
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Subtask,
) -> super::ApiResult<Parent> {
    let row = task_store
        .get_subtask_ref(input.subtask_id)
        .await
        .map_err(failed)?;
    Ok(Parent {
        task_id: row
            .map(|r| r.get_at::<i64>(2))
            .transpose()
            .map_err(failed)?,
    })
}

#[derive(Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
enum Lookup {
    Owned { task_id: i64, user_id: i64 },
    ById { task_id: i64 },
    Regular { task_id: i64 },
}

#[derive(Serialize)]
struct Snapshot {
    document: Option<Value>,
}

#[brz_http_server::post("/uds/tasks/snapshot", group = ipc, access = public)]
async fn snapshot(
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Lookup,
) -> super::ApiResult<Snapshot> {
    let store = task_store;
    let row = match input {
        Lookup::Owned { task_id, user_id } => store.get_task_owned(task_id, user_id).await,
        Lookup::ById { task_id } => store.get_task(task_id).await,
        Lookup::Regular { task_id } => store.get_regular_active_task(task_id).await,
    }
    .map_err(failed)?;
    let document = row
        .filter(|r| {
            !matches!(input, Lookup::ById { .. })
                || task_column::<String>(r, "kind").as_deref() == Some("Task")
        })
        .and_then(|r| task_column::<brz_mysql::Json<Value>>(&r, "json").map(|v| v.0));
    Ok(Snapshot { document })
}

#[derive(Deserialize)]
struct Backfill {
    task_id: i64,
    refs: Vec<Value>,
    resolved: Vec<(usize, i64)>,
}

#[derive(Serialize)]
struct Applied {
    updated: bool,
}

// Name-only bindings are upgraded opportunistically. Compare the exact refs
// observed by the reader so a concurrent edit cannot be overwritten.
#[brz_http_server::post("/uds/tasks/backfill-knowledge-ids", group = ipc, access = public)]
async fn backfill(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Backfill,
) -> super::ApiResult<Applied> {
    let mut refs = input.refs.clone();
    let invalid = || super::ApiError::bad_request("invalid knowledge binding");
    for (index, id) in input.resolved {
        let item = refs
            .get_mut(index)
            .and_then(Value::as_object_mut)
            .ok_or_else(invalid)?;
        if id <= 0
            || item.get("id").is_some_and(|v| !v.is_null())
            || item
                .get("name")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
        {
            return Err(invalid());
        }
        item.insert("id".to_owned(), Value::from(id));
    }
    let table = task_store
        .message_edit_tables(input.task_id)
        .await
        .map_err(failed)?
        .tasks;
    let sql = format!(
        "UPDATE {table} SET json=JSON_SET(json,'$.spec.knowledgeBaseRefs',CAST(? AS JSON)),updated_at=NOW() WHERE id=? AND kind='Task' AND namespace!='system' AND is_active=1 AND JSON_EXTRACT(json,'$.spec.knowledgeBaseRefs')=CAST(? AS JSON)"
    );
    let result = mysql
        .execute(
            sql,
            (
                brz_mysql::Json(refs),
                input.task_id,
                brz_mysql::Json(input.refs),
            ),
        )
        .await
        .map_err(failed)?;
    Ok(Applied {
        updated: result.rows_affected > 0,
    })
}
