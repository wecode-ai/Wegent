// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::config::AuthConfig;
use crate::user_reader::UserByIdReader;
use brz_http_server::Response;
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService as Tx};
use brz_redis::RedisService;
use serde_json::json;
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{Completion, run_with_options};
use wegent_identity::flexible_auth::FlexibleUser;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
use wegent_project_coordination::{
    loop_tasks::{
        assignment_events::{active_events, member_type_key},
        loop_repository::CommentRow,
    },
    project_issues::update_change_request_source,
};

#[derive(serde::Deserialize)]
struct Request {
    target_type: String,
    target_id: String,
    workflow_step: Option<String>,
    comment_body: Option<String>,
    notify_target: Option<bool>,
    runner_selection: Option<Value>,
    trigger: Option<String>,
}
fn invalid() -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid assignment")
}
impl Request {
    fn input(&self, version: i64) -> Result<AssignmentInput, FastApiError> {
        if self
            .comment_body
            .as_deref()
            .is_some_and(|body| !(1..=100000).contains(&body.chars().count()))
        {
            return Err(invalid());
        }
        let kind = match self.target_type.as_str() {
            "human" => "user",
            "agent" => "agent",
            _ => return Err(invalid()),
        };
        let target = if kind == "user" {
            self.target_id
                .parse::<i32>()
                .map_err(|_| invalid())?
                .to_string()
        } else {
            self.target_id.clone()
        };
        AssignmentInput::parse(
            json!({"version":version,"assignee_type":kind,"assignee_id":target,"workflow_step":self.workflow_step,"trigger":self.trigger.as_deref().unwrap_or("manual"),"notify_assignee":self.notify_target.unwrap_or(true),"runner_selection":self.runner_selection}),
        )
    }
}

async fn events(tx: &mut Tx, id: &str) -> Result<Vec<CommentRow>, FastApiError> {
    let indexed:Option<(String,)>=tx.fetch_optional(
        "SELECT id FROM loop_items WHERE resource_type='assignment_index' AND parent_id=? AND id=?",
        (id,wegent_project_participation::assignment_index::index_id("assignment-index",id))
    ).await.map_err(assignment_write_error)?;
    if indexed.is_some() {
        return tx.fetch_all(
            "SELECT e.id AS loop_items_id,e.loop_item_id AS loop_items_loop_item_id,
              NULL AS loop_items_description,e.created_by_user_id AS loop_items_created_by_user_id,
              e.created_at AS loop_items_created_at,e.updated_at AS loop_items_updated_at,e.metadata AS loop_items_metadata
             FROM loop_items a JOIN loop_items e ON e.id=a.loop_item_id
             WHERE a.parent_id=? AND a.resource_type='assignment_index' AND e.resource_type='comment'
               AND e.loop_item_id=? AND (e.deleted_at IS NULL OR e.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
             ORDER BY a.sort_order,e.id",(id,id)).await.map_err(assignment_write_error);
    }
    Ok(journal::comments_on(tx, id)
        .await
        .map_err(assignment_write_error)?
        .into_iter()
        .map(|c| c.event)
        .collect())
}

fn matching<'a>(
    rows: &'a [CommentRow],
    request: &Request,
) -> Option<wegent_project_coordination::loop_tasks::assignment_events::ActiveEvent<'a>> {
    active_events(rows).into_iter().find(|e| {
        member_type_key(e.metadata.target_type.as_deref()) == request.target_type
            && e.metadata.target_id.as_deref() == Some(request.target_id.trim())
            && e.metadata
                .workflow_step
                .as_deref()
                .unwrap_or_default()
                .trim()
                == request.workflow_step.as_deref().unwrap_or_default().trim()
    })
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/assignments")]
async fn create_assignment(
    #[inject(queue_scan)] scan: &Arc<QueueScan>,
    #[inject(issue_page_cache)] issue_page_cache: &IssuePageCache,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    item_id: &str,
    #[auth] actor: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let mut request: Request = serde_json::from_value(body).map_err(|_| invalid())?;
    let mut input = request.input(1)?;
    request.target_id = input.assignee_id.clone();
    let user = actor.0;
    let actor_id = user.id;
    let name = user.user_name.clone();
    wegent_project_participation::issue_access::ensure_shadow(
        scan.queue.project_issues(),
        &scan.attachment_http,
        item_id,
        actor_id,
    )
    .await?;
    let (saved,assignment,comment)=run_with_options(&scan.queue.mysql,store::automation_write_options(),async move |tx|{
        let item=locked(tx,item_id,actor_id).await?;
        let project=parse_project_id(&item.entity.cloud_project_id)?;
        let previous=events(tx,item_id).await?;
        if matching(&previous,&request).is_some_and(|e|e.metadata.trigger.as_deref()!=Some("default")){
            return Err(FastApiError::detail(StatusCode::CONFLICT,"Assignment is already active for this workflow step"));
        }
        input.version=item.entity.version;
        let external=find_external_project_on(&mut &mut *tx,item_id).await.map_err(assignment_write_error)?;
        let mut comment=Value::Null;
        if let Some(ref upstream)=external{
            if upstream.id!=item.entity.cloud_project_id{return Err(HttpError::todo_not_found().into_fastapi());}
            if let Some(content)=request.comment_body.as_deref(){
                let reads=wegent_project_coordination::ExternalIssueReads{mysql:&scan.queue.mysql,attachment_http:&http,jwt_key:&scan.queue.auth.jwt_key};
                let issue=wegent_project_coordination::loop_tasks::external_item(&reads,upstream,item_id,&user,true).await?;
                if !issue.can_edit{return Err(HttpError::insufficient_permission().into_fastapi());}
                comment=wegent_project_coordination::loop_tasks::comments::post_external_comment(&http,&scan.queue.auth.jwt_key,upstream,item_id,content).await?;
            }
        }
        let local=external.is_none();
        let principal=Actor::Verified(Box::new(user),local.then(||Box::new(item)),None);
        let saved=Box::pin(assign_on(tx,scan,issue_page_cache,&http,Some(project),item_id,principal,&input,None)).await.map_err(assignment_write_error)??;
        let rows=events(tx,item_id).await?;
        let event=matching(&rows,&request).ok_or_else(FastApiError::internal)?;
        let row=event.comment;
        let meta=event.metadata;
        let body=request.comment_body.as_deref().filter(|_|local).unwrap_or_default();
        if !body.is_empty(){
            comment=attach(tx,item_id,row,body,&name).await?;
        }
        let mut assignment=json!({"id":row.id,"issue_id":item_id,"target_type":request.target_type,"target_id":request.target_id,"target_name":meta.target_name.as_ref().and_then(Value::as_str).unwrap_or_default(),"workflow_step":meta.workflow_step.as_deref().filter(|s|!s.is_empty()),"body":body,"comment_id":row.id,"created_by_user_id":actor_id,"created_by_user_name":name,"status":"active","created_at":row.created_at.map(store::utc_timestamp),"updated_at":row.updated_at.map(store::utc_timestamp)});
        if let Some(receipt)=&meta.dispatch_receipt{assignment["dispatch_receipt"]=receipt.clone();}
        Ok(Completion::Commit((saved,assignment,comment)))
    },FastApiError::internal).await?;
    let issue = respond(scan, user_reader, item_id, saved, true).await?;
    comments::created(json!({"issue":issue,"assignment":assignment,"comment":comment}))
}

async fn locked(tx: &mut Tx, id: &str, user: i32) -> Result<Item, FastApiError> {
    let item = repository::item_on(&mut &mut *tx, id, true)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    let access = repository::require_access(&mut &mut *tx, &item, user, None).await?;
    if !access.can_assign() {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    Ok(item)
}

async fn attach(
    tx: &mut Tx,
    id: &str,
    row: &CommentRow,
    body: &str,
    name: &str,
) -> Result<Value, FastApiError> {
    tx.execute("UPDATE loop_items SET description=? WHERE id=? AND loop_item_id=? AND resource_type='comment'",(body,row.id.as_str(),id)).await.map_err(assignment_write_error)?;
    let (Json(mut metadata),): (Json<Value>,) = tx
        .fetch_one("SELECT metadata FROM loop_items WHERE id=?", (id,))
        .await
        .map_err(assignment_write_error)?;
    let previous = metadata.clone();
    update_change_request_source(&mut metadata, &format!("comment:{}", row.id), body);
    if previous != metadata {
        tx.execute(
            "UPDATE loop_items SET metadata=?,version=version+1 WHERE id=?",
            (Json(metadata), id),
        )
        .await
        .map_err(assignment_write_error)?;
    }
    Ok(
        json!({"id":row.id,"body":body,"author":name,"web_url":null,"created_at":row.created_at,"updated_at":row.updated_at}),
    )
}

#[brz_http_server::delete("/api/v1/loop-items/:item_id/assignments/:assignment_id")]
async fn remove_assignment(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    item_id: &str,
    assignment_id: &str,
    #[auth] user: FlexibleUser,
) -> Result<Response, FastApiError> {
    wegent_project_participation::issue_access::ensure_shadow(
        wegent_project_coordination::project_issues::IssueStore {
            mysql,
            credential_key: &auth_config.jwt_key,
        },
        attachment_http,
        item_id,
        user.id,
    )
    .await?;
    let recipients=run_with_options(mysql,store::automation_write_options(),async |tx|{
        let item=locked(tx,item_id,user.id).await?;
        let rows=events(tx,item_id).await?;
        let current=active_events(&rows);
        let target=current.iter().find(|e|e.comment.id==assignment_id).ok_or_else(||FastApiError::not_found("Assignment not found"))?;
        let meta=target.metadata;
        let project=item.entity.cloud_project_id;
        let data=json!({"event_type":"assignment","action":"unassign","assignment_event_id":assignment_id,"target_type":meta.target_type,"target_id":meta.target_id,"target_name":meta.target_name,"workflow_step":meta.workflow_step,"notify":false,"trigger":"manual"});
        store::insert(tx,"comment",json!({"cloud_project_id":project,"loop_item_id":item_id,"created_by_user_id":user.id,"updated_by_user_id":user.id,"status":"active","metadata":data})).await.map_err(assignment_write_error)?;
        let schema=LoopNodeSchema::load(tx).await.map_err(assignment_write_error)?;
        project_latest(tx,&schema,item_id).await.map_err(assignment_write_error)?;
        let recipients=change_recipients_for_item_on(&mut &mut *tx,item_id,project,item.entity.version+1,i64::from(item.entity.created_by_user_id.unwrap_or_default()),i64::from(user.id)).await.map_err(assignment_write_error)?;
        Ok(Completion::Commit(recipients))
    },FastApiError::internal).await?;
    queue_item_changes(redis.clone(), item_id, recipients, "assignment_removed");
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn project_latest(tx: &mut Tx, schema: &LoopNodeSchema, id: &str) -> MysqlResult<()> {
    let last = journal::refresh_index(tx, schema, id).await?;
    let mut user = schema.unset("assignee_user_id", "0").to_string();
    let mut team = schema.unset("assignee_team_id", "0").to_string();
    let mut agent = String::new();
    if let Some((kind, key)) = last {
        if kind == "human" {
            if let Ok(number) = key.parse::<i64>() {
                user = number.to_string();
            }
        } else {
            let found: Option<(i32,)> = tx
                .fetch_optional(
                    "SELECT 1 FROM loop_items WHERE id=? AND resource_type='chat_agent'",
                    (key.as_str(),),
                )
                .await?;
            if found.is_some() {
                agent = key;
            } else if let Ok(number) = key.parse::<i64>() {
                team = number.to_string();
            }
        }
    }
    tx.execute(format!("UPDATE loop_items SET assignee_user_id={user},assignee_agent_id=?,assignee_team_id={team},version=version+1,updated_at=now() WHERE id=?"),(agent,id)).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS"]
async fn unassign_projects_the_remaining_recipient_or_clears_the_issue() -> anyhow::Result<()> {
    use crate::migrations::mysql_tests::{isolated, seed_collaboration};

    isolated(async |mysql| {
        seed_collaboration(mysql).await?;
        mysql
            .with_transaction(async |tx| {
                let schema = LoopNodeSchema::load(tx).await?;
                let agent = json!({"id":"agent-a", "cloud_project_id":"1001"});
                store::insert(tx, "chat_agent", agent).await?;
                let recipients = [
                    ("10", "user", "8"),
                    ("11", "agent", "agent-a"),
                    ("12", "agent", "agent-b"),
                ];
                for (id, kind, target) in recipients {
                    let comment = json!({
                        "id":id, "cloud_project_id":"1001", "loop_item_id":"root",
                        "metadata":{"event_type":"assignment", "action":"assign",
                                    "target_type":kind, "target_id":target}
                    });
                    store::insert(tx, "comment", comment).await?;
                }
                for (removed, user, agent) in [("12", 0, "agent-a"), ("11", 8, ""), ("10", 0, "")] {
                    let comment = json!({
                        "cloud_project_id":"1001", "loop_item_id":"root",
                        "metadata":{"event_type":"assignment", "action":"unassign",
                                    "assignment_event_id":removed}
                    });
                    store::insert(tx, "comment", comment).await?;
                    project_latest(tx, &schema, "root").await?;
                    let saved: (i64, String, i64) = tx
                        .fetch_one(
                            "SELECT COALESCE(assignee_user_id,0), assignee_agent_id,
                                COALESCE(assignee_team_id,0) FROM loop_items WHERE id='root'",
                            (),
                        )
                        .await?;
                    assert_eq!(saved, (user, agent.to_owned(), 0));
                }
                Ok(())
            })
            .await?;
        Ok(())
    })
    .await
}
