// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    ApiResult, FastApiError, StatusCode, Value, checked_path, cloud_file_not_found,
    cloud_project_not_found, conflict, db_error, delivery_storage, internal_error, parse_file_id,
    response, storage_error, writer,
};
use brz_http_server::Response;
use brz_mysql::{FromMysqlRow, Mysql, MysqlTransaction, RequestMysql};
use futures_util::{StreamExt, stream};
use std::collections::HashSet;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as quote,
    transaction_outcome::{self, Completion},
};

#[derive(serde::Deserialize)]
pub(super) struct DeleteQuery {
    pub recursive: Option<String>,
}
pub(super) enum Action {
    Move { path: String, version: i64 },
    Delete { recursive: bool },
}
impl Action {
    pub(super) fn rename(body: &Value) -> ApiResult<Self> {
        let version = body["version"]
            .as_i64()
            .filter(|v| *v >= 1)
            .ok_or_else(|| {
                FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid version")
            })?;
        Ok(Self::Move {
            path: checked_path(body)?,
            version,
        })
    }
    pub(super) fn remove(query: DeleteQuery) -> ApiResult<Self> {
        let recursive = query
            .recursive
            .as_deref()
            .map(|s| wegent_http_compat::validation::query_bool("recursive", s))
            .transpose()?
            .unwrap_or(false);
        Ok(Self::Delete { recursive })
    }
}

#[derive(FromMysqlRow)]
struct Entry {
    id: String,
    path: String,
    kind: String,
    object_key: Option<String>,
    version: i64,
}
const FIELDS: &str = "id,path,kind,object_key,version";

fn descendants(path: &str) -> String {
    let prefix = path
        .replace('!', "!!")
        .replace('%', "!%")
        .replace('_', "!_");
    format!("path LIKE {} ESCAPE '!'", quote(&format!("{prefix}/%")))
}

async fn entries(
    tx: &mut impl MysqlTransaction,
    project: &str,
    id: &str,
    action: &Action,
) -> ApiResult<Vec<Entry>> {
    let sql = format!(
        "SELECT {FIELDS} FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='file' FOR UPDATE"
    );
    let root: Entry = tx
        .fetch_optional(sql, (id, project))
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_file_not_found)?;
    if let Action::Move { version, path } = action {
        if root.version != *version {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Cloud file changed",
            ));
        }
        if *path == root.path {
            return Ok(vec![]);
        }
    }
    let mut rows = vec![root];
    if rows[0].kind == "folder" {
        let restricted = matches!(action, Action::Delete { recursive: false });
        let limit = if restricted { " LIMIT 1" } else { "" };
        let sql = format!(
            "SELECT {FIELDS} FROM loop_items WHERE cloud_project_id=? AND resource_type='file' AND {}{limit} FOR UPDATE",
            descendants(&rows[0].path)
        );
        let children: Vec<Entry> = tx
            .fetch_all(sql, (project,))
            .await
            .map_err(internal_error)?;
        if restricted && !children.is_empty() {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Folder is not empty",
            ));
        }
        rows.extend(children);
    }
    Ok(rows)
}

pub(super) struct Object {
    pub id: String,
    pub key: String,
}
// A committed upload can move before cleanup observes the write. Only the
// immutable file ID and object key identify that upload across renames.
pub(super) async fn cleanup(
    mysql: &RequestMysql<'_>,
    http: &brz_http::RequestHttp<'_>,
    project: &str,
    objects: &[Object],
) -> ApiResult<()> {
    let mut failed = false;
    for batch in objects.chunks(128) {
        let ids = batch
            .iter()
            .map(|o| quote(&o.id))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT object_key FROM loop_items WHERE cloud_project_id=? AND resource_type='file' AND id IN ({ids}) AND object_key IS NOT NULL FOR UPDATE"
        );
        let live: Vec<(String,)> = mysql
            .fetch_all(sql, (project,))
            .await
            .map_err(internal_error)?;
        let keys: HashSet<_> = live.into_iter().map(|(key,)| key).collect();
        let obsolete = batch.iter().filter(|o| !keys.contains(&o.key));
        let requests: Vec<_> = obsolete
            .map(|o| delivery_storage::delete_object(http, &o.key))
            .collect();
        let mut results = stream::iter(requests).buffer_unordered(4);
        while let Some(result) = results.next().await {
            failed |= result.is_err();
        }
    }
    if failed {
        return Err(storage_error());
    }
    Ok(())
}

// Paths belong to the project tree. Moving an entry never changes its blob.
async fn relocate(
    tx: &mut impl MysqlTransaction,
    project: &str,
    rows: &[Entry],
    target: &str,
    actor: i32,
) -> ApiResult<()> {
    let root = &rows[0];
    let moving: HashSet<_> = rows.iter().map(|r| r.id.as_str()).collect();
    for batch in rows.chunks(256) {
        let mut replacements = Vec::with_capacity(batch.len());
        for entry in batch {
            let suffix = entry.path.strip_prefix(&root.path).ok_or_else(conflict)?;
            let path = format!("{target}{suffix}");
            super::validate_lengths(&path)?;
            replacements.push((entry, path));
        }
        let paths = replacements
            .iter()
            .map(|(_, p)| quote(p))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT id FROM loop_items WHERE cloud_project_id=? AND resource_type='file' AND path IN ({paths}) FOR UPDATE"
        );
        let collisions: Vec<(String,)> = tx
            .fetch_all(sql, (project,))
            .await
            .map_err(internal_error)?;
        if collisions.iter().any(|(id,)| !moving.contains(id.as_str())) {
            return Err(conflict());
        }
        let batch = &replacements;
        let ids = batch
            .iter()
            .map(|(r, _)| quote(&r.id))
            .collect::<Vec<_>>()
            .join(",");
        let updates = batch
            .iter()
            .map(|(r, p)| format!("WHEN {} THEN {}", quote(&r.id), quote(p)))
            .collect::<Vec<_>>()
            .join(" ");
        let sql = format!(
            "UPDATE loop_items SET path=CASE id {updates} END, name=SUBSTRING_INDEX(path,'/',-1),
          version=version+1,updated_by_user_id=?,updated_at=NOW()
          WHERE cloud_project_id=? AND resource_type='file' AND id IN ({ids})"
        );
        tx.execute(sql, (actor, project)).await.map_err(db_error)?;
    }
    Ok(())
}

pub(super) async fn change(
    mysql: &RequestMysql<'_>,
    http: &brz_http::RequestHttp<'_>,
    file_id: &str,
    actor: i32,
    action: Action,
) -> ApiResult<Response> {
    let id = parse_file_id(file_id)?.to_string();
    let row: Option<(String,)> = mysql
        .fetch_optional(
            "SELECT cloud_project_id FROM loop_items WHERE id=? AND resource_type='file'",
            (id.as_str(),),
        )
        .await
        .map_err(internal_error)?;
    let (project,) = row.ok_or_else(cloud_file_not_found)?;
    let number = project.parse().map_err(|_| cloud_project_not_found())?;
    let (body, stale) = transaction_outcome::run(mysql, async |tx| {
        writer(tx, number, actor).await?;
        let rows = entries(tx, &project, &id, &action).await?;
        match &action {
            Action::Move { path, .. } => {
                if !rows.is_empty() {
                    relocate(tx, &project, &rows, path, actor).await?;
                }
                Ok(Completion::Commit((Some(response(tx, &id).await?), Vec::new())))
            }
            Action::Delete { .. } => {
                for batch in rows.chunks(256){
                    let ids=batch.iter().map(|r|quote(&r.id)).collect::<Vec<_>>().join(",");
                    tx.execute(format!("DELETE FROM loop_items WHERE cloud_project_id=? AND resource_type='file' AND id IN ({ids})"),(project.as_str(),)).await.map_err(internal_error)?;
                }
                let stale = rows.into_iter().filter_map(|entry| {
                    let key = entry.object_key.filter(|s| !s.is_empty())?;
                    Some(Object { id:entry.id, key })
                }).collect();
                Ok(Completion::Commit((None, stale)))
            }
        }
    }, FastApiError::internal).await?;
    cleanup(mysql, http, &project, &stale).await?;
    match body {
        None => Ok(Response::empty(StatusCode::NO_CONTENT)),
        Some(value) => Ok(Response::owned_bytes(
            StatusCode::OK,
            serde_json::to_vec(&value).map_err(|_| FastApiError::internal())?,
        )
        .content_type("application/json")),
    }
}
