// SPDX-License-Identifier: Apache-2.0

//! Native collaboration public replies. Persist the reply and its Issue effects atomically.
mod author;
use crate::permissions::ResourceLookup;
pub(crate) use author::{manager_session, next_manager};
use brz_redis::RedisService;
mod authority;
mod manager_reply;
pub(crate) use manager_reply::{investigation_matches, manager_resume_id, manager_round_turn};
mod member_reply;
mod reply;
pub(crate) use reply::{MANAGER_TURN_LIMIT, ReplyRoute};
mod publication;

use super::{
    ActivityCommentCreate, CommentBody, Saved,
    automation::{CommentScope, authorize_scope_on},
    automation_journal, bounded, finish_publication, internal_detail, mentions,
    repository::{
        DEDUP_COLUMNS, advance_content_revision, mysql_literal as lit, protect_runner_binding,
        update_item,
    },
    validation_error,
    write::WriteError,
};
use crate::{config::AuthConfig, http_compat::FastApiError, issue_notification::Notification};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction, MysqlTransactionService};
use serde::Deserialize;
use serde_json::Value;

use wegent_identity::flexible_auth::DeferredFlexibleUser;
use wegent_project_coordination::{
    cloud_projects::parse_project_id,
    loop_item_executions::CommentExecution,
    loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS,
    project_execution::progress::{self, member_output},
};

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Start,
    Output,
    Terminal,
}

#[derive(Deserialize)]
struct Identity {
    #[serde(default)]
    wait_for_reply: bool,
    device_id: String,
    task_id: String,
    dispatch_id: String,
    message_id: String,
    trigger_comment_id: Option<String>,
    execution_trigger_comment_id: Option<String>,
    turn_id: Option<String>,
    phase: Option<Phase>,
    turn_status: Option<String>,
    turn_start_id: Option<String>,
    output_sha256: Option<String>,
}

impl Identity {
    fn public_body<'a>(
        &self,
        input: &'a ActivityCommentCreate,
    ) -> Result<CommentBody<'a>, FastApiError> {
        let automatic = self.phase == Some(Phase::Output)
            && !self.wait_for_reply
            && self.trigger_comment_id.is_none()
            && self.execution_trigger_comment_id.is_none()
            && input.reply_to_comment_id.is_none()
            && input.mentions.is_empty();
        let mut body = CommentBody::prepare(&input.body, automatic)?;
        if let Some(digest) = &self.output_sha256 {
            // A digest only identifies an already shortened output. It never
            // replaces the body comparison, authority or turn checks.
            if !automatic
                || body.text != input.body
                || !input.body.ends_with('…')
                || digest.len() != 64
                || !digest
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                return Err(invalid("Invalid collaboration output preview"));
            }
            body.digest = Some(digest.clone());
        }
        Ok(body)
    }

    fn decode(value: &Value) -> Result<Self, FastApiError> {
        let who: Self = serde_json::from_value(value.clone())
            .map_err(|e| validation_error("collaboration", &e.to_string()))?;
        for (field, id, limit) in [
            ("device_id", Some(&who.device_id), 255),
            ("task_id", Some(&who.task_id), 255),
            ("dispatch_id", Some(&who.dispatch_id), 255),
            ("message_id", Some(&who.message_id), 64),
            ("trigger_comment_id", who.trigger_comment_id.as_ref(), 64),
            (
                "execution_trigger_comment_id",
                who.execution_trigger_comment_id.as_ref(),
                64,
            ),
            (
                "turn_id",
                who.turn_id.as_ref(),
                if who.wait_for_reply {
                    MANAGER_TURN_LIMIT
                } else {
                    64
                },
            ),
        ] {
            if let Some(id) = id {
                bounded(id, 1, limit, &format!("collaboration.{field}"))?
            }
        }
        if who.turn_start_id.is_some() != (who.phase == Some(Phase::Terminal)) {
            return Err(invalid("Invalid turn start reference"));
        }
        if let Some(id) = &who.turn_start_id {
            bounded(id, 1, 64, "collaboration.turn_start_id")?;
        }
        match (&who.phase, who.turn_status.as_deref()) {
            (Some(Phase::Start), Some("running"))
            | (Some(Phase::Terminal), Some("completed" | "failed" | "cancelled"))
                if who.turn_id.as_ref() == Some(&who.message_id)
                    && !who.wait_for_reply
                    && who.trigger_comment_id.is_none()
                    && who.execution_trigger_comment_id.is_none() => {}
            (Some(Phase::Terminal), _) | (_, Some(_)) => {
                return Err(invalid("Invalid turn receipt"));
            }
            _ => {}
        }
        Ok(who)
    }
}

fn invalid(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, detail)
}
fn conflict(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, detail)
}
fn too_early(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::TOO_EARLY, detail)
}

const LIVE: &str = "(project_chat_messages.deleted_at IS NULL OR project_chat_messages.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";
fn messages(filter: &str) -> String {
    format!("SELECT {DEDUP_COLUMNS} FROM project_chat_messages WHERE {filter}")
}

#[derive(Default, FromMysqlRow)]
struct Message {
    #[mysql(rename = "project_chat_messages_id")]
    id: i64,
    #[mysql(rename = "project_chat_messages_message_id")]
    message_id: String,
    #[mysql(rename = "project_chat_messages_metadata")]
    metadata: Option<Json<Value>>,
    #[mysql(rename = "project_chat_messages_agent_id")]
    agent: String,
    #[mysql(rename = "project_chat_messages_runtime_device_id")]
    device: String,
    #[mysql(rename = "project_chat_messages_runtime_task_id")]
    task: String,
    #[mysql(rename = "project_chat_messages_content")]
    content: String,
    #[mysql(rename = "project_chat_messages_reply_to_message_id")]
    reply: String,
}
impl Message {
    fn meta(&self) -> &Value {
        self.metadata.as_ref().map(|v| &v.0).unwrap_or(&Value::Null)
    }
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn publish(
    lookup: ResourceLookup<'_>,
    auth: &AuthConfig,
    socketio_redis: Option<&RedisService>,
    http: &brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    principal: DeferredFlexibleUser,
    header: Option<&str>,
    input: &ActivityCommentCreate,
) -> Result<Value, FastApiError> {
    let who = Identity::decode(input.collaboration.as_ref().ok_or_else(internal_detail)?)?;
    // Normalize legacy output once before locking the Issue, even on retry.
    let body = who.public_body(input)?;
    let scope = CommentScope {
        project_id,
        item_id,
        project_number: parse_project_id(project_id)?,
    };
    let (saved, notifications) =
        super::write::persist!(lookup.mysql, principal, async |tx, user| {
            write_on(
                tx,
                lookup,
                (auth, http),
                &scope,
                user,
                input,
                (&who, header),
                &body,
            )
            .await
        })
        .await?;
    crate::issue_notification::deliver(lookup.mysql, lookup.redis, socketio_redis, notifications);
    finish_publication(lookup.mysql, lookup.redis, socketio_redis, item_id, saved).await
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn write_on(
    tx: &mut MysqlTransactionService,
    lookup: ResourceLookup<'_>,
    provider: (&AuthConfig, &brz_http::RequestHttp<'_>),
    scope: &CommentScope<'_>,
    user: &wegent_identity::auth::UserRow,
    input: &ActivityCommentCreate,
    (who, header): (&Identity, Option<&str>),
    body: &CommentBody<'_>,
) -> Result<(Saved, Vec<Notification>), WriteError> {
    let project = scope.project_id;
    let item_id = scope.item_id;
    let access = authorize_scope_on(tx, scope, user, provider).await??;
    // Refresh and lock the task even when scope came from a remote provider.
    let locked = format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND \
             loop_items.cloud_project_id = {} AND loop_items.resource_type = 'task' AND \
             (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', \
             '1970-01-01 00:00:01')) AND loop_items.resource_type IN ('task') FOR UPDATE",
        lit(item_id),
        lit(project)
    );
    let row: brz_mysql::MysqlRow = tx
        .fetch_optional(locked, ())
        .await?
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Issue not found"))?;
    let name = row.get("loop_items_name")?;
    let priority = row.get("loop_items_priority")?;
    let title = row.get("loop_items_title")?;
    let due_at = row.get("loop_items_due_at")?;
    let item = super::repository::TaskNodeRow::from_mysql_row(row)?;
    let issue = mentions::Issue {
        name,
        priority,
        title,
        due_at,
        status: item.status.clone(),
        metadata: item.metadata.clone(),
        assignee: item.assignee_user_id,
    };
    let mut metadata = item
        .metadata
        .as_ref()
        .and_then(|v| v.0.as_object())
        .cloned()
        .unwrap_or_default();
    let start = if let Some(id) = &who.turn_start_id {
        Some(publication::load_start(tx, project, item_id, id).await?)
    } else {
        None
    };
    let runs = if let Some(start) = &start {
        CommentExecution::for_turn(tx, project, item_id, start.dispatch, start.member).await?
    } else {
        CommentExecution::for_issue(tx, project, item_id).await?
    };
    let (dispatch, answer) = authority::dispatch(
        lookup,
        provider.0,
        tx,
        &runs,
        (who, header),
        user,
        item.metadata.as_ref().map(|m| &m.0).unwrap_or(&Value::Null),
    )
    .await?;
    let filter = format!(
        "project_chat_messages.project_id = {} AND project_chat_messages.task_id = {}",
        lit(project),
        lit(item_id)
    );
    let author = author::resolve(
        lookup.mysql,
        lookup.redis,
        tx,
        &runs,
        dispatch,
        who,
        &filter,
    )
    .await?;
    let mentions = &input.mentions;
    if who.trigger_comment_id.is_some() && input.reply_to_comment_id.is_some() {
        return Err(invalid("Choose one Issue reply target").into());
    }
    let publication = publication::Publication {
        dispatch,
        identity: who,
        author: &author,
        scope: &filter,
        body,
        mentions,
        target: who
            .trigger_comment_id
            .as_deref()
            .or(input.reply_to_comment_id.as_deref()),
    };
    if let Some(start) = start {
        let id = publication.settle_turn(tx, start).await?;
        return Ok((Saved::Existing { id }, Vec::new()));
    }
    let (mirror, reply_execution) = publication.mirror(tx, &runs).await?;
    let mut reply_meta = publication.metadata(mirror);
    let question = if who.wait_for_reply {
        reply_meta["wait_for_reply"] = Value::Bool(true);
        if author.member().is_none()
            && author.id == dispatch.execution.agent_id
            && dispatch.origin()["manager_agent_id"] == author.id
            && who.phase.is_none()
        {
            reply_meta["manager_dispatch_execution_id"] = dispatch.execution.id.into();
            Some(dispatch)
        } else {
            Some(
                author
                    .execution
                    .filter(|r| {
                        member_output(&reply_meta, &publication.body.text) == Some(r.execution.id)
                    })
                    .ok_or_else(|| {
                        invalid("A blocking question requires an active collaboration turn")
                    })?,
            )
        }
    } else {
        None
    };
    let key = match question {
        Some(run) if run.is_dispatch() => publication.key(&format!(
            "manager-question:{}:{}",
            who.turn_id.as_deref().unwrap_or_default(),
            who.message_id
        )),
        Some(member) => publication.key(&format!(
            "question:{}:{}",
            member.execution.id, who.message_id
        )),
        None => publication.key(&who.message_id),
    };
    let reply = publication.reply(tx).await?;
    if let Some(id) = publication
        .previous(tx, &key, &reply, reply_execution)
        .await?
    {
        return Ok((Saved::Existing { id }, Vec::new()));
    }
    let message_id = crate::wework_auth_tokens::uuid4_hex()?;
    mentions::validate_agents(tx, project, item_id, user.id, mentions, access.external).await??;
    publication.close_guidance(tx, &reply).await?;
    automation_journal::enqueue_on(tx, project, item_id, &message_id, true).await?;
    let external = access.external.then_some(super::external::ExternalIssue {
        auth: provider.0,
        http: provider.1,
        project_id: project,
        item_id,
    });
    let pending = mentions::stage_as(
        tx,
        project,
        item_id,
        user,
        &author.name,
        &publication.body.text,
        mentions,
        if question.is_some() {
            mentions::Audience::Blocking
        } else {
            mentions::Audience::Discussion
        },
        reply.preview.as_deref(),
        &message_id,
        Some(&issue),
        access.project.as_ref(),
        external.as_ref(),
    )
    .await??;
    if let Some(source) = question {
        reply::authorize_recipients(tx, dispatch, source, &pending.recipients).await?;
    }
    advance_content_revision(&mut metadata);
    protect_runner_binding(tx, item_id, &mut metadata).await?;
    update_item(tx, &item, item_id, &metadata, false, None, None).await?;
    pending.advance(tx, item_id).await?;
    let saved = tx
        .execute(
            publication.insert(&message_id, &key, &reply, &reply_meta),
            (),
        )
        .await?;
    if let Some(source) = question {
        // The outbox may still be publishing the start card. A question can
        // anchor its own discussion in the same transaction as the assignment.
        let thread = if reply.root_id.is_empty() {
            &message_id
        } else {
            &reply.root_id
        };
        let question_id = saved.last_insert_id as i64;
        reply::ask(
            tx,
            source,
            (who, answer),
            thread,
            &message_id,
            question_id,
            &pending,
        )
        .await?;
    }
    // Only the authenticated member activity can attest to progress. Keep public
    // replies unbound so Runtime deltas cannot overwrite the conversation.
    if let Some(execution) = member_output(&reply_meta, &publication.body.text)
        && !author.execution.is_some_and(|r| {
            r.execution.id == execution && progress::has_output(r.origin(), execution)
        })
    {
        // Lock the current attempt so a simultaneous ACK cannot be overwritten.
        // JSON_SET re-formats the entire TEXT column and can exceed its byte limit.
        let current: Option<(brz_mysql::Json<Value>, i64)> = tx
            .fetch_optional(
                "SELECT execution_payload, OCTET_LENGTH(execution_payload) FROM loop_item_executions \
             WHERE id=? AND loop_item_id=? AND cloud_project_id=? AND runtime_task_id=? \
             AND status IN ('claimed','running') FOR UPDATE",
                (execution, item_id, project, who.task_id.as_str()),
            )
            .await?;
        if let Some((brz_mysql::Json(mut intent), bytes)) = current
            && !progress::has_output(&intent["origin_context"], execution)
            && progress::can_record_output(&intent, bytes as usize)
        {
            intent["origin_context"]["public_output_execution_id"] = serde_json::json!(execution);
            let encoded =
                wegent_project_coordination::project_execution::dispatch::encode(&intent)?;
            tx.execute(
                "UPDATE loop_item_executions SET execution_payload=?, version=version+1 WHERE id=?",
                (encoded, execution),
            )
            .await?;
        }
    }
    let notices = pending.flush(tx).await?;
    Ok((
        Saved::Inserted {
            id: saved.last_insert_id as i64,
        },
        notices,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn terminal_receipt_requires_a_matching_native_turn_and_start() {
        let mut receipt = json!({"device_id":"d","dispatch_id":"g","task_id":"t","message_id":"m","phase":"terminal","turn_status":"completed","turn_id":"m","turn_start_id":"root"});
        assert!(Identity::decode(&receipt).is_ok());
        receipt["turn_status"] = json!("running");
        assert!(Identity::decode(&receipt).is_err());
        receipt["turn_status"] = json!("failed");
        receipt["turn_id"] = json!("other");
        assert!(Identity::decode(&receipt).is_err());
        receipt["turn_id"] = json!("m");
        receipt["turn_start_id"] = Value::Null;
        assert!(Identity::decode(&receipt).is_err());
    }

    #[test]
    fn identity_requires_bounded_device_dispatch_and_turn_fields() {
        let mut identity = json!({"device_id":"d","dispatch_id":"g","task_id":"t","message_id":"m","phase":"start"});
        assert!(Identity::decode(&identity).is_ok());
        identity["phase"] = json!("bogus");
        assert!(Identity::decode(&identity).is_err());
        identity["phase"] = json!("output");
        identity["turn_id"] = json!("");
        assert!(Identity::decode(&identity).is_err());
        identity["turn_id"] = json!("ok");
        identity["task_id"] = json!("x".repeat(256));
        assert!(Identity::decode(&identity).is_err());
    }
}
