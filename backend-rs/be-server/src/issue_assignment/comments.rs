// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::config::AuthConfig;
use crate::user_reader::UserByIdReader;
use brz_http::RequestHttp;
use brz_http_server::Response;
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlTransaction};
use brz_redis::RedisService;
use serde_json::json;
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{Completion, run};
use wegent_identity::flexible_auth::FlexibleUser;
use wegent_project_coordination::{
    ExternalIssueReads,
    loop_tasks::{comments::post_external_comment, external_item},
    project_issues::update_change_request_source,
};

pub(super) fn created(value: Value) -> Result<Response, FastApiError> {
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&value).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/comments")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn post_comment(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(attachment_http)] http: RequestHttp<'_>,
    item_id: &str,
    #[auth] actor: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let content = body["body"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Comment body is required")
        })?;
    let (_, comment) = add(
        mysql,
        redis.as_ref(),
        auth_config,
        user_reader,
        &http,
        &actor.0,
        item_id,
        content,
        None,
    )
    .await?;
    created(comment)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn add(
    mut mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    user_reader: &Arc<dyn UserByIdReader>,
    http: &RequestHttp<'_>,
    user: &UserRow,
    id: &str,
    body: &str,
    target: Option<i64>,
) -> Result<(Option<LoopItemResponse>, Value), FastApiError> {
    let mismatch = || FastApiError::detail(StatusCode::NOT_FOUND, "Issue not found");
    if let Some(project) = find_external_project_on(&mut mysql, id)
        .await
        .map_err(assignment_write_error)?
    {
        if target.is_some_and(|p| project.id != p.to_string()) {
            return Err(mismatch());
        }
        let reads = ExternalIssueReads {
            mysql,
            attachment_http: http,
            jwt_key: &auth_config.jwt_key,
        };
        let issue = external_item(&reads, &project, id, user, true).await?;
        if !issue.can_view_detail {
            return Err(mismatch());
        }
        if !issue.permissions.comment {
            return Err(HttpError::insufficient_permission().into_fastapi());
        }
        let comment = post_external_comment(http, &auth_config.jwt_key, &project, id, body).await?;
        return Ok((Some(issue), comment));
    }
    let (saved,comment,recipients)=run(mysql,async |tx|{
        let mut item=repository::item_on(&mut &mut *tx,id,true).await.map_err(assignment_write_error)?.ok_or_else(HttpError::todo_not_found)?;
        let project=&item.entity.cloud_project_id;
        if target.is_some_and(|p|project!=&p.to_string()){return Err(mismatch());}
        let access=repository::require_access(&mut &mut *tx,&item,user.id,None).await?;
        if access.provider()!="local"{return Err(mismatch());}
        if !access.can_comment() {
            return Err(HttpError::insufficient_permission().into_fastapi());
        }
        let comment=store::insert(tx,"comment",json!({"cloud_project_id":project,"loop_item_id":id,"description":body,"created_by_user_id":user.id,"updated_by_user_id":user.id,"status":"active"})).await.map_err(assignment_write_error)?;
        let before=item.metadata.clone();
        update_change_request_source(&mut item.metadata,&format!("comment:{comment}"),body);
        let recipients=if before!=item.metadata{
            tx.execute("UPDATE loop_items SET metadata=?,version=version+1,updated_at=now() WHERE id=?",(Json(item.metadata),id)).await.map_err(assignment_write_error)?;
            item.entity.version+=1;
            Some(change_recipients_for_item_on(&mut &mut *tx,id,project.clone(),item.entity.version,i64::from(item.entity.created_by_user_id.unwrap_or_default()),i64::from(user.id)).await.map_err(assignment_write_error)?)
        }else{None};
        let (created_at,updated_at):(String,String)=tx.fetch_one("SELECT DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s'),DATE_FORMAT(updated_at,'%Y-%m-%dT%H:%i:%s') FROM loop_items WHERE id=?",(comment.as_str(),)).await.map_err(assignment_write_error)?;
        let response=json!({"id":comment,"body":body,"author":user.user_name,"web_url":null,"created_at":created_at,"updated_at":updated_at});
        Ok(Completion::Commit((target.map(|_|(item.entity,access)),response,recipients)))
    },FastApiError::internal).await?;
    if let Some(recipients) = recipients {
        queue_item_changes(redis.cloned(), id, recipients, "badges");
    }
    let issue = match saved {
        Some((item, access)) => {
            Some(project_response(mysql, user_reader, &item, user, &access).await?)
        }
        None => None,
    };
    Ok((issue, comment))
}
mod imports;
