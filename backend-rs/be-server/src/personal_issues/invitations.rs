//! Issue invitations use the same collaborator rows with or without a project.

use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::collections::HashSet;
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;

use brz_http_server::{Query, Response, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use serde_json::json;
use wegent_identity::auth::session_auth_error;
use wegent_identity::flexible_auth::{TransactionFlexibleUser, flexible_user_in_transaction};
use wegent_project_coordination::loop_tasks::issue_invitation::TEAM_INVITATION_SOURCE;
use wegent_project_coordination::project_store::DATABASE_NOW_SQL;

use super::{
    FastApiError, Issue, Metadata, assignment_count, assistant, internal, locked, locked_issue_node,
};

#[derive(FromMysqlRow)]
struct IssueScope {
    project_id: Option<String>,
    security_level: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct InvitationQuery {
    pub(super) project_id: Option<String>,
}

#[brz_http_server::delete("/api/v1/loop-items/:item_id/collaborators/:collaborator_user_id")]
pub(super) async fn remove_collaborator(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[auth] principal: TransactionFlexibleUser,
    item_id: &str,
    collaborator_user_id: i32,
    query: Query<InvitationQuery>,
) -> Result<Response, FastApiError> {
    if !matches!(principal, TransactionFlexibleUser::Session(_))
        && query.0.project_id.as_deref().is_none_or(str::is_empty)
    {
        return Err(FastApiError::unauthorized("User session required"));
    }
    let outcome = mysql
        .with_transaction(async move |tx| {
            let user = match flexible_user_in_transaction(tx, principal).await {
                Ok(user) => user,
                Err(error) => return Ok(Err(session_auth_error(error))),
            };
            remove_on(
                tx,
                item_id,
                collaborator_user_id,
                user.id,
                query.0.project_id.as_deref(),
            )
            .await
        })
        .await
        .map_err(internal)?;
    if let Some(assignee) = outcome? {
        assignment_count::invalidate(redis.as_ref(), assignee).await;
    }
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn remove_on(
    tx: &mut impl MysqlTransaction,
    issue_id: &str,
    recipient: i32,
    actor: i32,
    project_id: Option<&str>,
) -> MysqlResult<Result<Option<i32>, FastApiError>> {
    let personal = match authorize_invitation_edit(tx, issue_id, actor, project_id).await? {
        Ok(personal) => personal,
        Err(error) => return Ok(Err(error)),
    };
    let invitation: Option<(String,)> = tx.fetch_optional(
        "SELECT id FROM loop_items WHERE resource_type='collaborator' AND loop_item_id=? AND user_id=?
         AND COALESCE(source,'')<>? ORDER BY id LIMIT 1 FOR UPDATE",
        (issue_id, recipient, TEAM_INVITATION_SOURCE),
    ).await?;
    let Some((id,)) = invitation else {
        return Ok(Err(missing("Collaborator not found")));
    };
    let keep_team_invitation = personal.as_ref().is_some_and(|issue| {
        issue
            .metadata
            .0
            .resource_participants
            .iter()
            .any(|resource| resource.human_ids.contains(&recipient))
    });
    if keep_team_invitation {
        tx.execute(
            "UPDATE loop_items SET source=? WHERE id=?",
            (TEAM_INVITATION_SOURCE, id),
        )
        .await?;
    } else {
        tx.execute("DELETE FROM loop_items WHERE id=?", (id,))
            .await?;
    }
    match personal {
        Some(issue) => Ok(Ok(
            update_personal_issue(tx, &issue, recipient, actor).await?
        )),
        None => Ok(Ok(None)),
    }
}

async fn authorize_invitation_edit(
    tx: &mut impl MysqlTransaction,
    issue_id: &str,
    actor: i32,
    project_id: Option<&str>,
) -> MysqlResult<Result<Option<Issue>, FastApiError>> {
    let scope: Option<IssueScope> = tx.fetch_optional(
        "SELECT NULLIF(cloud_project_id,'') AS project_id,
         CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.security_level')),'null')
            AS CHAR CHARACTER SET utf8mb4) AS security_level
         FROM loop_items WHERE id=? AND resource_type='task'
         AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) FOR UPDATE",
        (issue_id,),
    ).await?;
    let Some(scope) =
        scope.filter(|row| project_id.is_none() || row.project_id.as_deref() == project_id)
    else {
        return Ok(Err(missing("TODO not found")));
    };
    if let Some(project_id) = scope.project_id {
        if let Err(error) =
            wegent_project_coordination::loop_tasks::item_access::require_project_collaborator_edit(
                &mut &mut *tx,
                issue_id,
                &project_id,
                scope.security_level.as_deref(),
                actor,
            )
            .await
        {
            return Ok(Err(error.into_fastapi()));
        }
        Ok(Ok(None))
    } else {
        let Some(issue) = locked(tx, issue_id)
            .await?
            .filter(|row| row.can_read(actor))
        else {
            return Ok(Err(missing("TODO not found")));
        };
        if issue.creator_id != actor {
            return Ok(Err(FastApiError::forbidden(
                "Only the creator can manage invitations",
            )));
        }
        Ok(Ok(Some(issue)))
    }
}

async fn update_personal_issue(
    tx: &mut impl MysqlTransaction,
    issue: &Issue,
    recipient: i32,
    actor: i32,
) -> MysqlResult<Option<i32>> {
    let issue_id = issue.id.as_str();
    let cleared = issue.assignee_id.filter(|assignee| *assignee == recipient);
    if cleared.is_some() {
        let assignment_issue = locked_issue_node(tx, issue_id).await?;
        assistant::retire_reservation(tx, issue_id, issue.metadata.0.assignment_id.as_deref())
            .await?;
        crate::background_jobs::project::assignments::clear_human_assignment(
            tx,
            &assignment_issue,
            i64::from(actor),
        )
        .await?;
        tx.execute(
            format!(
                "UPDATE loop_items SET assignee_user_id=NULL,
             metadata=JSON_REMOVE(metadata,'$.assignment_id','$.assigned_at'),
             version=version+1,updated_at={DATABASE_NOW_SQL} WHERE id=?"
            ),
            (issue_id,),
        )
        .await?;
    } else {
        tx.execute(
            format!(
                "UPDATE loop_items SET version=version+1,updated_at={DATABASE_NOW_SQL} WHERE id=?"
            ),
            (issue_id,),
        )
        .await?;
    }
    Ok(cleared)
}

fn missing(detail: &str) -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, detail)
}

fn source(direct: &HashSet<i32>, user_id: i32) -> &'static str {
    if direct.contains(&user_id) {
        "manual"
    } else {
        TEAM_INVITATION_SOURCE
    }
}

async fn insert(
    tx: &mut impl MysqlTransaction,
    issue_id: &str,
    user_id: i32,
    actor_id: i32,
    source: &str,
) -> MysqlResult<()> {
    wegent_project_coordination::project_store::insert(
        tx,
        "collaborator",
        json!({
            "loop_item_id": issue_id,
            "user_id": user_id,
            "added_by_user_id": actor_id,
            "source": source,
        }),
    )
    .await?;
    Ok(())
}

pub(super) async fn sync(
    tx: &mut impl MysqlTransaction,
    issue_id: &str,
    actor_id: i32,
    previous: Option<&Metadata>,
    next: &Metadata,
) -> MysqlResult<()> {
    let previous_people = previous.map_or(&[][..], |row| row.participants.as_slice());
    let previous_direct = previous.map_or(&[][..], Metadata::direct_people);
    if previous_people == next.participants && previous_direct == next.direct_people() {
        return Ok(());
    }
    let previous_people: HashSet<_> = previous_people.iter().copied().collect();
    let previous_direct: HashSet<_> = previous_direct.iter().copied().collect();
    let next_people: HashSet<_> = next.participants.iter().copied().collect();
    let next_direct: HashSet<_> = next.direct_people().iter().copied().collect();
    for &user_id in previous_people.difference(&next_people) {
        tx.execute(
            "DELETE FROM loop_items WHERE resource_type='collaborator' AND loop_item_id=? AND user_id=?",
            (issue_id, user_id),
        )
        .await?;
    }
    for &user_id in &next.participants {
        let source = source(&next_direct, user_id);
        if !previous_people.contains(&user_id) {
            insert(tx, issue_id, user_id, actor_id, source).await?;
        } else if previous_direct.contains(&user_id) != next_direct.contains(&user_id) {
            tx.execute(
                "UPDATE loop_items SET source=? WHERE resource_type='collaborator' AND loop_item_id=? AND user_id=?",
                (source, issue_id, user_id),
            ).await?;
        }
    }
    Ok(())
}

pub(super) async fn move_to_project(
    tx: &mut impl MysqlTransaction,
    issue_id: &str,
    project_id: &str,
    owner_id: i32,
) -> MysqlResult<()> {
    tx.execute(
        "DELETE FROM loop_items WHERE resource_type='collaborator' AND loop_item_id=? AND user_id=?",
        (issue_id, owner_id),
    )
    .await?;
    tx.execute(
        "UPDATE loop_items SET cloud_project_id=?,source='manual' WHERE resource_type='collaborator' AND loop_item_id=?",
        (project_id, issue_id),
    )
    .await?;
    Ok(())
}

#[derive(serde::Deserialize)]
struct AddCollaborator {
    user_id: i32,
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/collaborators")]
async fn add_collaborator(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] issue_im_recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[auth] principal: TransactionFlexibleUser,
    item_id: &str,
    query: Query<InvitationQuery>,
    body: AddCollaborator,
) -> Result<Response, FastApiError> {
    use crate::background_jobs::project::notifications;
    use crate::transaction_outcome::{Completion, run};
    let project = query.0.project_id.as_deref().filter(|s| !s.is_empty());
    if !matches!(principal, TransactionFlexibleUser::Session(_)) && project.is_none() {
        return Err(FastApiError::unauthorized("User session required"));
    }
    let recipient = body.user_id;
    if recipient <= 0 {
        return Err(crate::issue_assignment::inactive_recipient());
    }
    let (data,notice)=run(mysql,async move |tx|{
        let actor=flexible_user_in_transaction(tx,principal).await.map_err(session_auth_error)?.id;
        let personal=authorize_invitation_edit(tx,item_id,actor,project).await.map_err(internal)??;
        let account:Option<(String,Option<String>)>=tx.fetch_optional("SELECT user_name,email FROM users WHERE id=? AND is_active=1",(recipient,)).await.map_err(internal)?;
        let (name,email)=account.ok_or_else(crate::issue_assignment::inactive_recipient)?;
        let existing:Option<(String,String)>=tx.fetch_optional("SELECT id,COALESCE(source,'') FROM loop_items WHERE resource_type='collaborator' AND loop_item_id=? AND user_id=? LIMIT 1 FOR UPDATE",(item_id,recipient)).await.map_err(internal)?;
        let item=locked_issue_node(tx,item_id).await.map_err(internal)?;
        let project=if personal.is_none(){
            Some(wegent_project_coordination::project_store::get_on(&mut &mut *tx,"project",&item.cloud_project_id).await.map_err(internal)?.ok_or_else(||missing("Cloud project not found"))?)
        }else{None};
        let external=project.as_ref().is_some_and(|p|matches!(p.metadata.0["task_provider"].as_str(),Some("github"|"gitlab")));
        let promoted=existing.as_ref().is_some_and(|(_,source)|(personal.is_some()&&source==TEAM_INVITATION_SOURCE)||(external&&source!="manual")||(project.is_some() && matches!(source.as_str(), "task"|"delivery")));
        if let Some((id,_))=&existing{
            if promoted{tx.execute("UPDATE loop_items SET source='manual',updated_at=NOW() WHERE id=? AND resource_type='collaborator'",(id.as_str(),)).await.map_err(internal)?;}
        }else{insert(tx,item_id,recipient,actor,"manual").await.map_err(internal)?;}
        if personal.is_some()&&(promoted||existing.is_none()){
            tx.execute("UPDATE loop_items SET version=version+1,updated_at=NOW() WHERE id=? AND resource_type='task'",(item_id,)).await.map_err(internal)?;
        }
        let notice=if (existing.is_none()||(promoted&&external)) && ![item.created_by_user_id,item.assignee_user_id].contains(&i64::from(recipient)){
            let payload=if let Some(project)=project{
                json!({"projectId":project.id,"projectName":project.name,"itemId":item.id,"itemTitle":item.title,"itemStatus":item.status,"itemPriority":item.priority})
            }else{json!({"personalIssueId":item.id,"itemTitle":item.title,"assigned":false})};
            Some(super::participation_notice(tx,recipient,actor,false,payload).await.map_err(internal)?)
        }else{None};
        let (id,source,added,created):(String,String,i32,chrono::NaiveDateTime)=tx.fetch_one("SELECT id,source,added_by_user_id,created_at FROM loop_items WHERE resource_type='collaborator' AND loop_item_id=? AND user_id=? LIMIT 1",(item_id,recipient)).await.map_err(internal)?;
        let body=json!({"id":id,"loop_item_id":item_id,"user_id":recipient,"user_name":name,"email":if personal.is_some(){None}else{email},"source":source,"added_by_user_id":added,"created_at":created});
        let data=serde_json::to_vec(&body).map_err(|_|FastApiError::internal())?;
        Ok(Completion::Commit((data,notice)))
    },FastApiError::internal).await?;
    if let Some(notice) = notice {
        notifications::deliver(mysql, redis.as_ref(), issue_im_recipient.as_deref(), notice).await
    }
    Ok(Response::owned_bytes(StatusCode::CREATED, data).content_type("application/json"))
}
