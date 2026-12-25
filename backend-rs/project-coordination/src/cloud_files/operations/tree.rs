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
    pub path: String,
    pub key: String,
}
#[derive(Default)]
struct Effects {
    old: Vec<Object>,
    new: Vec<Object>,
}

// Object keys are unique to the write. Check references after an ambiguous
// commit before deleting any staged object, including case-only moves.
pub(super) async fn cleanup(
    mysql: &RequestMysql<'_>,
    http: &brz_http::RequestHttp<'_>,
    project: &str,
    objects: &[Object],
) -> ApiResult<()> {
    let mut failed = false;
    for batch in objects.chunks(128) {
        let paths = batch
            .iter()
            .map(|o| quote(&o.path))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT object_key FROM loop_items WHERE cloud_project_id=? AND resource_type='file' AND path IN ({paths}) AND object_key IS NOT NULL"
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

async fn copy_batch(
    http: &brz_http::RequestHttp<'_>,
    batch: &[(&Entry, String, Option<String>)],
    effects: &mut Effects,
) -> ApiResult<()> {
    let mut calls = Vec::new();
    for (entry, path, key) in batch {
        if let (Some(source), Some(key)) = (&entry.object_key, key) {
            effects.new.push(Object {
                path: path.clone(),
                key: key.clone(),
            });
            calls.push(delivery_storage::copy_object(http, source, key));
        }
    }
    let mut requests = stream::iter(calls).buffer_unordered(4);
    let mut failed = false;
    while let Some(result) = requests.next().await {
        failed |= result.is_err();
    }
    if failed {
        return Err(storage_error());
    }
    Ok(())
}

async fn relocate(
    tx: &mut impl MysqlTransaction,
    http: &brz_http::RequestHttp<'_>,
    project: &str,
    prefix: &str,
    rows: &[Entry],
    target: &str,
    actor: i32,
    effects: &mut Effects,
) -> ApiResult<()> {
    let root = &rows[0];
    let moving: HashSet<_> = rows.iter().map(|r| r.id.as_str()).collect();
    let prefix = format!("{prefix}/{}", crate::project_store::new_uuid());
    for batch in rows.chunks(256) {
        let mut replacements = Vec::with_capacity(batch.len());
        for entry in batch {
            let suffix = entry.path.strip_prefix(&root.path).ok_or_else(conflict)?;
            let path = format!("{target}{suffix}");
            super::validate_lengths(&path)?;
            let key = entry
                .object_key
                .as_deref()
                .filter(|k| !k.is_empty())
                .map(|_| format!("{prefix}/shared/{path}"));
            replacements.push((entry, path, key));
        }
        let paths = replacements
            .iter()
            .map(|(_, p, _)| quote(p))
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
        copy_batch(http, &replacements, effects).await?;
        let batch = &replacements;
        let ids = batch
            .iter()
            .map(|(r, _, _)| quote(&r.id))
            .collect::<Vec<_>>()
            .join(",");
        let updates = batch
            .iter()
            .map(|(r, p, _)| format!("WHEN {} THEN {}", quote(&r.id), quote(p)))
            .collect::<Vec<_>>()
            .join(" ");
        let sql = format!(
            "UPDATE loop_items SET path=CASE id {updates} END, name=SUBSTRING_INDEX(path,'/',-1),
          object_key=IF(object_key IS NULL OR object_key='',object_key,CONCAT(?,'/shared/',path)),
          version=version+1,updated_by_user_id=?,updated_at=NOW()
          WHERE cloud_project_id=? AND resource_type='file' AND id IN ({ids})"
        );
        tx.execute(sql, (prefix.as_str(), actor, project))
            .await
            .map_err(db_error)?;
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
    let mut effects = Effects::default();
    let result=transaction_outcome::run(mysql,async |tx|{
        let prefix=writer(tx,number,actor).await?;
        let rows=entries(tx,&project,&id,&action).await?;
        effects.old=rows.iter().filter_map(|r|r.object_key.as_ref().filter(|s|!s.is_empty()).map(|key|Object{path:r.path.clone(),key:key.clone()})).collect();
        let body=match &action{
            Action::Move{path,..}=>{
                if prefix.is_empty() && rows.iter().any(|r|r.object_key.as_deref().is_some_and(|s|!s.is_empty())){return Err(storage_error())}
                if !rows.is_empty(){relocate(tx,http,&project,&prefix,&rows,path,actor,&mut effects).await?;}
                Some(response(tx,&id).await?)
            }
            Action::Delete{..}=>{
                for batch in rows.chunks(256){
                    let ids=batch.iter().map(|r|quote(&r.id)).collect::<Vec<_>>().join(",");
                    tx.execute(format!("DELETE FROM loop_items WHERE cloud_project_id=? AND resource_type='file' AND id IN ({ids})"),(project.as_str(),)).await.map_err(internal_error)?;
                }
                None
            }
        };
        Ok(Completion::Commit(body))
    },FastApiError::internal).await;
    let stale = if result.is_ok() {
        &effects.old
    } else {
        &effects.new
    };
    if let Err(error) = cleanup(mysql, http, &project, stale).await {
        tracing::error!("Cloud file object cleanup failed");
        if result.is_ok() {
            return Err(error);
        }
    }
    match result? {
        None => Ok(Response::empty(StatusCode::NO_CONTENT)),
        Some(value) => Ok(Response::owned_bytes(
            StatusCode::OK,
            serde_json::to_vec(&value).map_err(|_| FastApiError::internal())?,
        )
        .content_type("application/json")),
    }
}
