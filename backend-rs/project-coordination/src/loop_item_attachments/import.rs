// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Import owned conversation attachments, serialized by the destination task row.
use std::collections::{BTreeMap, HashMap, HashSet};

use brz_http::RequestHttp;
use brz_http_server::{Response, StatusCode};
use brz_mysql::{Mysql, MysqlTransaction, RequestMysql};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_attachments::{
    get_attachment_binary_data, get_context_optional_with_user, minio_client::MinioConfig,
};
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as quote,
    transaction_outcome::{Completion, run},
};
use wegent_http_compat::FastApiError;

use super::{
    handler::{item_role, require_item_view_access},
    repository::{AttachmentRow, get_task_item},
    response::AttachmentResponse,
    upload::{Project, refresh},
};
use crate::{
    ProjectState,
    cloud_projects::{LOOP_ITEMS_COLUMNS, WORKSPACE_ID_COLUMN},
    delivery_storage,
    loop_node_storage::{LoopNodeSchema, json_literal},
    loop_tasks::{auth::FlexibleUser, http_error::HttpError, loop_repository::has_permission},
};

struct Payload {
    context: i64,
    name: String,
    mime: String,
    bytes: Vec<u8>,
}

fn contexts(body: &Value) -> Result<Vec<i64>, FastApiError> {
    let Some(value) = body.get("context_ids") else {
        return Err(FastApiError::validation(
            json!([{"type":"missing","loc":["body","context_ids"],"msg":"Field required","input":body}]),
        ));
    };
    let Some(list) = value.as_array() else {
        return Err(FastApiError::validation(
            json!([{"type":"list_type","loc":["body","context_ids"],"msg":"Input should be a valid list","input":value}]),
        ));
    };
    if list.is_empty() {
        return Err(FastApiError::validation(
            json!([{"type":"too_short","loc":["body","context_ids"],"msg":"List should have at least 1 item after validation, not 0","input":list,"ctx":{"field_type":"List","min_length":1,"actual_length":0}}]),
        ));
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for (i, v) in list.iter().enumerate() {
        let id=v.as_i64().or_else(||v.as_str()?.trim().parse().ok()).ok_or_else(||FastApiError::validation(json!([{"type":"int_parsing","loc":["body","context_ids",i],"msg":"Input should be a valid integer, unable to parse string as an integer","input":v}])))?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/attachments/import-contexts",group=project_coordination)]
async fn import_contexts(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: RequestHttp<'_>,
    #[auth] user: FlexibleUser,
    item_id: &str,
    body: Value,
) -> Result<Response, FastApiError> {
    let ids = contexts(&body)?;
    let item = get_task_item(&mysql, item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    require_item_view_access(&mysql, &item, user.id).await?;
    let role = item_role(&mysql, &item, user.id).await?;
    if !has_permission(&role, "Developer") {
        return Err(HttpError::insufficient_permission().into());
    }
    let project:Project=mysql.fetch_optional(format!("SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND loop_items.resource_type IN ('project')",quote(item.project().ok_or_else(HttpError::todo_not_found)?)),()).await.map_err(HttpError::internal)?.ok_or_else(HttpError::cloud_project_not_found)?;
    let max = crate::config::env_or_dotenv("DELIVERY_MAX_ASSET_SIZE_MB")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(2048)
        .saturating_mul(1024 * 1024);
    let mut payloads = Vec::new();
    let minio = MinioConfig::from_env();
    for &id in &ids {
        let context = get_context_optional_with_user(&mysql, id, i64::from(user.id))
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(|| FastApiError::not_found("Attachment context not found"))?;
        if context.context_type != "attachment" || context.status != "ready" {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Attachment context is not ready",
            ));
        }
        let bytes =
            get_attachment_binary_data(&mysql, &state.attachment_http, minio.as_ref(), &context)
                .await
                .map_err(|_| FastApiError::internal())?
                .ok_or_else(|| {
                    FastApiError::detail(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "Attachment content is unavailable",
                    )
                })?;
        if bytes.len() > max {
            return Err(FastApiError::detail(
                StatusCode::PAYLOAD_TOO_LARGE,
                "TODO attachment is too large",
            ));
        }
        let mime = context.mime_type();
        payloads.push(Payload {
            context: id,
            name: context.original_filename().chars().take(255).collect(),
            mime: if mime.is_empty() {
                "application/octet-stream".into()
            } else {
                mime
            },
            bytes,
        });
    }
    let mut written = Vec::new();
    let result=run(&mysql,async |tx|{
        let _:brz_mysql::MysqlRow=tx.fetch_one(format!("SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND loop_items.resource_type IN ('task') FOR UPDATE",quote(item_id)),()).await.map_err(HttpError::internal)?;
        let rows:Vec<AttachmentRow>=tx.fetch_all(format!("SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.loop_item_id = {} AND loop_items.resource_type IN ('attachment')",quote(item_id)),()).await.map_err(HttpError::internal)?;
        let mut existing=HashMap::new();
        for row in rows {
            if let Some(id)=row.metadata.as_ref().and_then(|m|m.0.get("source_context_id")).and_then(|v|v.as_i64().or_else(||v.as_str()?.parse().ok())){
                existing.insert(id,AttachmentResponse::from_row(&row));
            }
        }
        let mut pending=Vec::new();
        for payload in &payloads {
            if existing.contains_key(&payload.context){continue;}
            let id=crate::project_store::new_uuid();
            let key=format!("projects/{}/loop-items/{item_id}/attachments/{id}",project.public_id);
            pending.push((payload,id,key));
        }
        if pending.is_empty(){return Ok(Completion::Rollback((existing,vec![])));}
        for (p,_,key) in &pending {
            delivery_storage::write_attachment(&http,key,&p.bytes,&p.mime).await.map_err(|_|FastApiError::detail(StatusCode::SERVICE_UNAVAILABLE,"Delivery object storage is unavailable"))?;
            written.push(key.clone());
        }
        let schema=LoopNodeSchema::load(tx).await.map_err(HttpError::internal)?;
        let mut imported=Vec::new();
        for (p,id,key) in pending {
            let fields=BTreeMap::from([
                ("id",quote(&id)),("resource_type","'attachment'".into()),("loop_item_id",quote(item_id)),
                ("display_name",quote(&p.name)),("object_key",quote(&key)),("content_type",quote(&p.mime)),
                ("size_bytes",p.bytes.len().to_string()),("sha256",quote(&format!("{:x}",Sha256::digest(&p.bytes)))),
                ("created_by_user_id",user.id.to_string()),("metadata",json_literal(&json!({"source_context_id":p.context}))),
            ]);
            schema.insert(tx,fields).await.map_err(HttpError::internal)?;
            imported.push((p.context,id));
        }
        Ok(Completion::Commit((existing,imported)))
    },FastApiError::internal).await;
    let (mut attachments, imported) = match result {
        Ok(value) => value,
        Err(error) => {
            for key in written {
                let _ = delivery_storage::delete_object(&http, &key).await;
            }
            return Err(error);
        }
    };
    for (context, id) in imported {
        attachments.insert(context, refresh(&mysql, &id).await?);
    }
    let ordered = ids
        .iter()
        .map(|id| attachments.remove(id).ok_or_else(FastApiError::internal))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&ordered).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn imports_distinct_contexts_in_first_seen_order() {
        assert_eq!(
            contexts(&json!({"context_ids":[4,"2",4,2,7]})).unwrap(),
            [4, 2, 7]
        );
        for body in [
            json!({}),
            json!({"context_ids":[]}),
            json!({"context_ids":["bad"]}),
        ] {
            assert_eq!(
                contexts(&body).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }
}
