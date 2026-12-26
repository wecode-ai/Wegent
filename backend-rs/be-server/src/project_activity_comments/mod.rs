// SPDX-License-Identifier: Apache-2.0

//! `POST /api/v1/cloud-projects/{project_id}/loop-items/{item_id}/activity-comments`
//!
//! Source: `app/api/endpoints/issue_activity_comments.py` (`add_activity_comment`)
//! and `app/services/project_chat/stand_in_replies.py`
//! (`publish_stand_in_reply`). The stand-in branch persists a public
//! `project_chat_messages` reply owned by the caller's Stand-in identity without
//! dispatching an execution, then publishes the Issue change and the created
//! message to the Wework Runtime rooms.
mod assistant;
mod automation;
pub(crate) use automation::{BoardComment, board_comment, stage_board_comment, valid_board_source};
mod automation_journal;
mod collaboration;
mod delete;
pub(crate) use collaboration::{
    MANAGER_TURN_LIMIT, ReplyRoute, manager_resume_id, manager_round_turn, manager_session,
    next_manager,
};
mod external;
mod mentions;
mod push;
mod read;
pub(crate) use read::board_comments;
mod read_repository;
mod read_view;
mod repository;
mod write;
pub(crate) use push::queue_item_changes;
pub(crate) use repository::DEDUP_COLUMNS as ACTIVITY_COLUMNS;
pub(crate) use repository::{change_recipients_for_item_on, project_access_details_on};

use brz_http_server::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::borrow::Cow;
use wegent_identity::flexible_auth::DeferredFlexibleUser;
use wegent_project_coordination::cloud_projects::members;
use wegent_project_coordination::cloud_projects::{cloud_project_not_found, parse_project_id};
use wegent_project_coordination::project_chat_message::{message_view, shared_message_payload};

pub(crate) use self::push::publish_created_message;
pub(crate) use self::repository::protect_runner_binding;
use self::repository::{
    BareMessageRow, ExistingReply, active_task_bindings, advance_content_revision,
    automatic_project_status, change_recipients_on, dispatch_endpoint_belongs_to,
    existing_public_reply, human_task_bindings, insert_public_reply, lock_task_item,
    message_metadata_publication, public_reply_key, reload_message_on, sha256_hex, update_item,
    user_name_on,
};
use crate::http_compat::FastApiError;
use crate::state::AppState;

/// Publish one persisted project chat message to the live project-chat rooms.
pub(crate) async fn publish_project_message(state: &AppState, project_id: &str, message_id: &str) {
    let row = match crate::socketio::project_chat_messages::load_message_by_message_id(
        state, project_id, message_id,
    )
    .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(?error, message_id, "project message reload failed");
            return;
        }
    };
    let view = message_view(&row);
    publish_created_message(
        state.socketio_redis.as_ref().or(state.redis.as_ref()),
        &shared_message_payload(&view),
    )
    .await;
}

/// `StandInPublicReply` (`app/schemas/issue_activity_comment.py`).
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct StandInPublicReply {
    device_id: String,
    task_id: String,
    role_id: String,
    role_name: String,
    message_id: String,
    human_assignment_id: Option<String>,
    trigger_comment_id: Option<String>,
    status: Option<String>,
    evidence_refs: Vec<String>,
    publish_policy: Option<String>,
    next_action: Option<String>,
}

impl StandInPublicReply {
    fn status(&self) -> &str {
        self.status.as_deref().unwrap_or("completed")
    }

    fn publish_policy(&self) -> &str {
        self.publish_policy.as_deref().unwrap_or("summary_only")
    }
}

#[derive(Debug, Deserialize)]
struct AssistantPublicationSource {
    device_id: String,
    task_id: String,
    #[serde(default)]
    requires_confirmation: bool,
}

/// `IssueActivityCommentCreate` (`LoopItemCommentCreate` + publication fields).
#[derive(Debug, Deserialize)]
struct ActivityCommentCreate {
    body: String,
    #[serde(default)]
    client_message_id: Option<String>,
    #[serde(default)]
    mentions: Vec<Value>,
    #[serde(default)]
    stand_in: Option<StandInPublicReply>,
    #[serde(default)]
    collaboration: Option<Value>,
    #[serde(default)]
    reply_to_comment_id: Option<String>,
    #[serde(default)]
    assistant_source: Option<AssistantPublicationSource>,
    #[serde(default)]
    automation_source: Option<automation::AutomationPublicationSource>,
}

// MySQL TEXT limits bytes. Only automatic output can be shortened.
pub(crate) const COMMENT_BYTES: usize = u16::MAX as usize;

pub(crate) struct CommentBody<'a> {
    original: &'a str,
    normalized: &'a str,
    pub text: Cow<'a, str>,
    digest: Option<String>,
    trimmed_digest: Option<String>,
}

impl<'a> CommentBody<'a> {
    pub fn prepare(original: &'a str, automatic: bool) -> Result<Self, FastApiError> {
        let normalized = original.trim();
        let text = if automatic {
            if normalized.is_empty() {
                return Err(validation_error("body", "Empty automatic output"));
            }
            wegent_protocol::collaboration::activity_preview(normalized)
        } else {
            validate_content_size(original)?;
            Cow::Borrowed(original)
        };
        let digest = (text != original).then(|| sha256_hex(original.as_bytes()));
        let trimmed_digest =
            (automatic && normalized.len() != original.len() && text != normalized)
                .then(|| sha256_hex(normalized.as_bytes()));
        Ok(Self {
            original,
            normalized,
            text,
            digest,
            trimmed_digest,
        })
    }

    // Decisions trim boundary whitespace. Public retries compare the entire
    // request, but a repeated decision uses the normalized report identity.
    fn decision_digest(&self) -> Option<&str> {
        if self.original.len() != self.normalized.len() {
            self.trimmed_digest.as_deref()
        } else {
            self.digest.as_deref()
        }
    }

    pub fn record_digest(&self, metadata: &mut Value) {
        if let Some(digest) = &self.digest {
            metadata["collaboration_output_sha256"] = json!(digest);
        }
    }

    pub fn decision(comment: &'a str, automatic: bool) -> Result<Self, FastApiError> {
        let mut body = Self::prepare(comment, automatic && comment.len() > COMMENT_BYTES)?;
        // A decision can fit in TEXT while its corresponding automatic
        // output has already been shortened by the Executor.
        if automatic
            && body.digest.is_none()
            && comment
                .chars()
                .nth(wegent_protocol::collaboration::ACTIVITY_PREVIEW_CHARS)
                .is_some()
        {
            body.digest = Some(sha256_hex(comment.as_bytes()));
        }
        Ok(body)
    }
}

fn validate_content_size(body: &str) -> Result<(), FastApiError> {
    if body.len() > COMMENT_BYTES {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Issue comment exceeds 65535 UTF-8 bytes. Shorten the comment or attach the report.",
        ));
    }
    Ok(())
}

impl ActivityCommentCreate {
    fn validate(&mut self) -> Result<(), FastApiError> {
        if self.body.is_empty() {
            return Err(validation_error(
                "body",
                "String should have at least 1 character",
            ));
        }
        if self.collaboration.is_none() {
            validate_content_size(&self.body)?;
        }
        if let Some(value) = &self.client_message_id {
            bounded(value, 1, 64, "client_message_id")?;
        }
        if let Some(value) = &self.reply_to_comment_id {
            bounded(value, 1, 64, "reply_to_comment_id")?;
        }
        if self.mentions.len() > 64 {
            return Err(validation_error(
                "mentions",
                "List should have at most 64 items",
            ));
        }
        self.mentions = mentions::normalized(self)?;
        if let Some(identity) = &self.stand_in {
            bounded(&identity.device_id, 1, 255, "stand_in.device_id")?;
            bounded(&identity.task_id, 1, 255, "stand_in.task_id")?;
            bounded(&identity.role_id, 1, 128, "stand_in.role_id")?;
            bounded(&identity.role_name, 1, 100, "stand_in.role_name")?;
            bounded(&identity.message_id, 1, 64, "stand_in.message_id")?;
            if let Some(value) = &identity.human_assignment_id {
                bounded(value, 0, 255, "stand_in.human_assignment_id")?;
            }
            if let Some(value) = &identity.trigger_comment_id {
                bounded(value, 0, 64, "stand_in.trigger_comment_id")?;
            }
            if let Some(value) = &identity.status {
                bounded(value, 0, 32, "stand_in.status")?;
            }
            if let Some(value) = &identity.publish_policy {
                bounded(value, 0, 32, "stand_in.publish_policy")?;
            }
            if let Some(value) = &identity.next_action {
                bounded(value, 0, 500, "stand_in.next_action")?;
            }
            if identity.evidence_refs.len() > 64 {
                return Err(validation_error(
                    "stand_in.evidence_refs",
                    "List should have at most 64 items",
                ));
            }
        }
        if let Some(source) = &self.assistant_source {
            bounded(&source.device_id, 1, 255, "assistant_source.device_id")?;
            bounded(&source.task_id, 1, 255, "assistant_source.task_id")?;
        }
        if [
            self.stand_in.is_some(),
            self.collaboration.is_some(),
            self.assistant_source.is_some(),
            self.automation_source.is_some(),
        ]
        .into_iter()
        .filter(|&present| present)
        .count()
            > 1
        {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Issue comment has multiple publication sources",
            ));
        }
        Ok(())
    }
}

fn bounded(value: &str, minimum: usize, maximum: usize, field: &str) -> Result<(), FastApiError> {
    let length = value.chars().count();
    if length < minimum || length > maximum {
        let (kind, msg, ctx) = if length < minimum {
            (
                "string_too_short",
                "String should have at least 1 character".to_owned(),
                json!({"min_length": minimum}),
            )
        } else {
            (
                "string_too_long",
                format!("String should have at most {maximum} characters"),
                json!({"max_length": maximum}),
            )
        };
        return Err(FastApiError::request_validation(json!([{
            "type": kind,"loc": field_location(field),"msg":msg,"input":value,"ctx":ctx
        }])));
    }
    Ok(())
}

fn field_location(field: &str) -> Vec<Value> {
    std::iter::once(json!("body"))
        .chain(field.split('.').map(|part| {
            part.parse::<usize>()
                .map_or_else(|_| json!(part), |i| json!(i))
        }))
        .collect()
}

fn validation_error(field: &str, message: &str) -> FastApiError {
    FastApiError::request_validation(json!([{
        "type": "value_error",
        "loc": field_location(field),
        "msg": message,
    }]))
}

fn decode_body(body: Value) -> Result<ActivityCommentCreate, FastApiError> {
    for key in ["status", "publish_policy"] {
        if body
            .get("stand_in")
            .and_then(|v| v.get(key))
            .is_some_and(Value::is_null)
        {
            return Err(FastApiError::request_validation(json!([{
                "type":"string_type","loc":["body","stand_in",key],
                "msg":"Input should be a valid string","input":null
            }])));
        }
    }
    serde_json::from_value(body).map_err(|error| {
        FastApiError::request_validation(json!([{
            "type": "model_attributes_type",
            "loc": ["body"],
            "msg": error.to_string(),
        }]))
    })
}

/// `POST /api/v1/cloud-projects/{project_id}/loop-items/{item_id}/activity-comments`.
#[brz_http_server::post("/api/v1/cloud-projects/:project_id/loop-items/:item_id/activity-comments")]
async fn add_activity_comment(
    #[inject(state)] state: &AppState,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    #[auth] current_user: DeferredFlexibleUser,
    #[header("authorization")] header: Option<&str>,
    body: Value,
) -> Result<Value, FastApiError> {
    let mut input = decode_body(body)?;
    input.validate()?;
    if input.collaboration.is_some() {
        return collaboration::publish(
            state,
            &http,
            project_id,
            item_id,
            current_user,
            header,
            &input,
        )
        .await;
    }
    let Some(identity) = input.stand_in.as_ref() else {
        return automation::publish(state, &http, project_id, item_id, current_user, &input).await;
    };
    publish_stand_in_reply(
        state,
        &http,
        project_id,
        item_id,
        current_user,
        &input.body,
        identity,
    )
    .await
}

/// Outcome of the committed write, replayed after the transaction.
enum Saved {
    Inserted { id: i64 },
    Existing { id: i64 },
    RemoteOnly { id: i64 },
}

/// `publish_stand_in_reply` plus the HTTP comment projection and pushes.
async fn publish_stand_in_reply(
    state: &AppState,
    http: &brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    principal: DeferredFlexibleUser,
    body: &str,
    identity: &StandInPublicReply,
) -> Result<Value, FastApiError> {
    let project_number = parse_project_id(project_id)?;

    let scope = automation::CommentScope {
        project_id,
        item_id,
        project_number,
    };
    let outcome = write::persist!(&state.mysql, principal, async |transaction, user| {
        let user_id = user.id;
        let access =
            automation::authorize_scope_on(transaction, &scope, user, (state, http)).await??;
        let project_context = match access.project {
            Some(project) => project,
            // An explicit invitation gives access to this Issue only. Load the
            // board's status rules without granting broader project access.
            None => members::project_entity_on(&mut &mut *transaction, project_number)
                .await?
                .ok_or_else(cloud_project_not_found)?,
        };

        // `resolve_owned_device_alias(...) is None`.
        let device = {
            let mut query = &mut *transaction;
            wegent_device_identity::resolve_owned_device_alias_on(
                &mut query,
                i64::from(user_id),
                &identity.device_id,
            )
            .await?
        };
        if device.is_none() {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "The stand-in device is no longer active",
            )
            .into());
        }

        // `db.query(LoopItem).filter_by(id=item_id).populate_existing()
        // .with_for_update().one()`.
        let item = lock_task_item(transaction, item_id).await?;
        let Some(item) = item else {
            return Err(
                FastApiError::detail(StatusCode::NOT_FOUND, "Project task not found").into(),
            );
        };

        // `active_task_binding_query(...).all()` first expands owned
        // device aliases, then locks the matching execution rows.
        let device_ids =
            wegent_project_coordination::loop_tasks::task_binding::owned_device_aliases_on(
                transaction,
                user_id,
                &identity.device_id,
            )
            .await?;
        let bindings = active_task_bindings(
            transaction,
            project_id,
            item_id,
            user_id,
            &identity.task_id,
            &device_ids,
        )
        .await?;
        let Some(binding) = bindings.first() else {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "The stand-in has no owned Issue session binding",
            )
            .into());
        };

        let sender = format!(
            "stand-in:{user_id}:{}",
            sha256_hex(identity.role_id.as_bytes())
        );
        let client = public_reply_key(
            project_id,
            item_id,
            &identity.device_id,
            &identity.task_id,
            &identity.message_id,
        );
        match existing_public_reply(transaction, &sender, &client, body).await? {
            ExistingReply::None => {}
            ExistingReply::Same(id) => return Ok(Saved::Existing { id }),
            ExistingReply::Conflict => {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "The public message identity already has different content",
                )
                .into());
            }
        }

        let Ok(message_id) = crate::wework_auth_tokens::uuid4_hex() else {
            return Err(FastApiError::detail(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Cannot allocate a comment identity",
            )
            .into());
        };
        let raw_metadata = item
            .metadata
            .as_ref()
            .map(|json| json.0.clone())
            .unwrap_or_else(|| json!({}));
        let mut item_metadata = raw_metadata.as_object().cloned().unwrap_or_else(Map::new);
        let policy = item_metadata
            .get("assistant_autonomy_policy")
            .cloned()
            .unwrap_or(Value::Null);
        let owner_matches =
            dispatch_endpoint_belongs_to(&item_metadata, user_id, &identity.role_id);
        let summary_candidate = item_metadata
            .get("assistant_dispatch_role")
            .and_then(Value::as_str)
            == Some("member")
            && owner_matches
            && item_metadata.get("awaiting_public_summary") == Some(&Value::Bool(true))
            && item_metadata.get("publish_policy").and_then(Value::as_str) == Some("summary_only")
            && identity.status() == "completed";
        let current_dispatch = if let Some(requested) = identity
            .human_assignment_id
            .as_deref()
            .filter(|id| !id.is_empty())
            && summary_candidate
            && bindings.iter().any(|binding| {
                binding
                    .metadata
                    .as_ref()
                    .and_then(|json| json.0.value.as_ref())
                    .and_then(|metadata| metadata.human_assignment_id.as_deref())
                    == Some(requested)
            }) {
            human_task_bindings(transaction, &item, user_id, &project_context, item_id)
                .await?
                .as_ref()
                .and_then(|binding| binding.get("humanAssignmentId"))
                .and_then(Value::as_str)
                == Some(requested)
        } else {
            false
        };
        let completion_status = automatic_project_status(
            &project_context,
            item.status.as_deref().unwrap_or_default(),
            "completed",
        );
        let review_status = automatic_project_status(
            &project_context,
            item.status.as_deref().unwrap_or_default(),
            "in_review",
        );
        let auto_publish = current_dispatch
            && item_metadata.get("risk_level").and_then(Value::as_str) == Some("low")
            && identity.publish_policy() == "summary_only"
            && !body.trim().is_empty()
            && policy.get("automatic") == Some(&Value::Bool(true))
            && policy.get("ask_before_act") == Some(&Value::Bool(false))
            && policy.get("risk_ceiling").and_then(Value::as_str) == Some("low");
        let dispatch_review = current_dispatch
            && !auto_publish
            && review_status != item.status.as_deref().unwrap_or_default();
        let original_status = item.status.clone().unwrap_or_default();
        let mut status_changed = false;
        let mut completed_at = None;
        if auto_publish {
            message_metadata_publication(&mut item_metadata, &message_id);
            if completion_status != original_status && original_status != "in_review" {
                repository::write_status_change(
                    &mut item_metadata,
                    &project_context,
                    &original_status,
                    &completion_status,
                    "assistant_publication",
                    Some(user_id),
                    Some(user_id),
                );
                status_changed = true;
                completed_at = Some(chrono::Utc::now().naive_utc());
            }
        } else if dispatch_review {
            item_metadata.insert("awaiting_public_summary".into(), Value::Bool(false));
            item_metadata.insert("assistant_result_message_id".into(), json!(message_id));
            repository::write_status_change(
                &mut item_metadata,
                &project_context,
                &original_status,
                &review_status,
                "assistant_result",
                Some(user_id),
                None,
            );
            status_changed = true;
        }
        advance_content_revision(&mut item_metadata);

        automation_journal::enqueue_on(transaction, project_id, item_id, &message_id, true).await?;

        // `_preserve_issue_runner_binding` (`before_update`): the write
        // re-reads the persisted metadata under the row lock and keeps the
        // server-owned runner affinity.
        protect_runner_binding(transaction, item_id, &mut item_metadata).await?;

        update_item(
            transaction,
            &item,
            item_id,
            &item_metadata,
            status_changed,
            if status_changed {
                Some(if auto_publish {
                    completion_status.as_str()
                } else {
                    review_status.as_str()
                })
            } else {
                None
            },
            completed_at,
        )
        .await?;

        let mut metadata = json!({
            "execution_dispatch": "comment_only",
            "member_assistant_result": {
                "status": identity.status(),
                "summary": body,
                "evidence_refs": &identity.evidence_refs,
                "publish_policy": identity.publish_policy(),
                "next_action": &identity.next_action,
            },
            "stand_in": {
                "user_id": user_id,
                "role_id": &identity.role_id,
                "message_id": &identity.message_id,
                "human_assignment_id": &identity.human_assignment_id,
                "binding_id": &binding.id,
                "device_id": &binding.device_id,
                "task_id": &binding.task_id,
            },
        });
        if auto_publish {
            metadata["assistant_publication"] = json!({
                "verified": true,
                "published_by": "ai",
                "policy": "automatic_low_risk",
            });
        }
        let inserted = insert_public_reply(
            transaction,
            project_id,
            item_id,
            &sender,
            &client,
            body,
            &message_id,
            identity.role_name.as_str(),
            &metadata,
        )
        .await?;
        Ok(Saved::Inserted { id: inserted })
    })
    .await?;
    finish_publication(state, item_id, outcome).await
}

async fn finish_publication(
    state: &AppState,
    item_id: &str,
    saved: Saved,
) -> Result<Value, FastApiError> {
    let inserted = matches!(saved, Saved::Inserted { .. });
    let id = match saved {
        Saved::Inserted { id } | Saved::Existing { id } | Saved::RemoteOnly { id } => id,
    };

    // `_commit`'s post-commit session and the message refresh are one
    // read-only transaction on one connection (the recorded
    // 2926632..2926880 stream); the Runtime pushes run before it ends.
    let view = state
        .mysql
        .with_transaction(async |transaction| {
            let recipients = if inserted {
                let mut query = &mut *transaction;
                change_recipients_on(&mut query, item_id, 0).await?
            } else {
                None
            };
            // The Source schedules recipient notifications independently of
            // the reload. Poll the reload first to let both make progress
            // when its recorded response crosses the first notification.
            let row = {
                let mut query = &mut *transaction;
                let mut reload = std::pin::pin!(reload_message_on(&mut query, id));
                let initial = futures_util::poll!(reload.as_mut());
                if let Some(recipients) = recipients {
                    queue_item_changes(state.redis.clone(), item_id, recipients, "project_chat");
                }
                match initial {
                    std::task::Poll::Ready(row) => row?,
                    std::task::Poll::Pending => reload.await?,
                }
            };
            let Some(row) = row else {
                return Err(brz_mysql::MysqlError::RowNotFound);
            };
            // `message_provenance` reloads the actor's name after the refresh.
            let actor_id = match actor_user_id(&row) {
                None if row.sender_type() == "agent" => {
                    let message = row.clone().into_message_row();
                    let mut query = &mut *transaction;
                    match read_repository::trigger_owner(&mut query, &message).await? {
                        Some(id) => Some(id),
                        None => read_repository::agent_identity(&mut query, &message)
                            .await?
                            .and_then(|agent| agent.creator),
                    }
                }
                id => id,
            };
            let actor_name = match actor_id {
                Some(actor_id) => {
                    let mut query = &mut *transaction;
                    user_name_on(&mut query, actor_id).await?
                }
                None => None,
            };
            let view = comment_view_from(&row, actor_id, actor_name);
            publish_created_message(
                state.socketio_redis.as_ref().or(state.redis.as_ref()),
                &view,
            )
            .await;
            Ok(view)
        })
        .await
        .map_err(internal_error)?;
    Ok(publication_response(&view))
}

/// The publishing user can open their assistant trace. The shared push
/// retains its restricted view and never includes a private Runtime address.
fn publication_response(view: &Value) -> Value {
    let mut response = activity_comment_response(view);
    if view["sender"]["type"] == "user" && !view["traceRef"].is_null() {
        response["trace_state"] = json!("available");
    }
    response
}

/// `message_view` with the source's actor identity resolution.
fn comment_view_from(
    row: &BareMessageRow,
    actor_id: Option<i64>,
    actor_name: Option<String>,
) -> Value {
    let mut view = message_view(&row.clone().into_message_row());
    if let Some(actor_id) = actor_id {
        view["actorUserId"] = json!(actor_id.to_string());
        if let Some(name) = actor_name {
            view["actorDisplayName"] = json!(name);
        }
    }
    shared_message_payload(&view)
}

/// `message_provenance.message_actor_id`.
fn actor_user_id(row: &BareMessageRow) -> Option<i64> {
    if row.sender_type() == "user" {
        return row.sender_id().parse::<i64>().ok();
    }
    let metadata = row.raw_metadata();
    let user_id = metadata.get("stand_in")?.get("user_id")?.as_i64()?;
    (user_id > 0).then_some(user_id)
}

/// `_comment_view(message)` over the shared message projection.
fn activity_comment_response(view: &Value) -> Value {
    let metadata = &view["metadata"];
    let mentions = metadata
        .get("mentions")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let stand_in_reply_to = metadata
        .get("stand_in_reply_to")
        .cloned()
        .unwrap_or(Value::Null);
    json!({
        "id": view["messageId"],
        "body": view["content"],
        "author": view["sender"]["name"],
        "web_url": Value::Null,
        // FastAPI's response_model serializes the UTC datetime as RFC 3339
        // with `Z`, unlike `model_dump(mode="json")`'s `+00:00` push payload.
        "created_at": utc_rfc3339_z(&view["createdAt"]),
        "updated_at": utc_rfc3339_z(&view["updatedAt"]),
        "sequence_number": view["sequenceNumber"],
        "reply_to_comment_id": view["replyToMessageId"],
        "root_comment_id": view["rootMessageId"],
        "mentions": mentions,
        "stand_in_reply_to": stand_in_reply_to,
        "actor_user_id": view["actorUserId"],
        "actor_display_name": view["actorDisplayName"],
        "generation_source": view["generationSource"],
        "publication_source": view["publicationSource"],
        "confirmation_state": view["confirmationState"],
        "trace_ref": view["traceRef"],
        "trace_state": view["traceState"],
    })
}

/// Pydantic v2's JSON datetime rendering: a UTC offset becomes the `Z`
/// suffix, and the fractional part uses `SecondsFormat::AutoSi` (no fraction,
/// or exactly 3/6/9 digits).
fn utc_rfc3339_z(value: &Value) -> Value {
    let Some(text) = value.as_str() else {
        return value.clone();
    };
    let Some(base) = text.strip_suffix("+00:00") else {
        return value.clone();
    };
    let normalized = match base.split_once('.') {
        Some((head, fraction)) => {
            let fraction = fraction.trim_end_matches('0');
            let width = if fraction.is_empty() {
                0
            } else if fraction.len() <= 3 {
                3
            } else if fraction.len() <= 6 {
                6
            } else {
                9
            };
            if width == 0 {
                head.to_string()
            } else {
                format!("{head}.{fraction:0<width$}", width = width)
            }
        }
        None => base.to_string(),
    };
    Value::String(format!("{normalized}Z"))
}

fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "activity comment dependency failure");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn internal_detail() -> FastApiError {
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

#[cfg(test)]
mod tests {
    use super::repository::{mysql_literal, public_reply_key, sha256_hex};
    use super::*;

    #[test]
    fn activity_comment_route_is_registered() {
        const PATH: &str =
            "/api/v1/cloud-projects/:project_id/loop-items/:item_id/activity-comments";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;

        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .filter(|route| route.path == PATH)
        .fold(0, |methods, route| methods | route.methods);
        assert_eq!(registered & (GET | POST), GET | POST);
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>(
            )
            .flat_map(|entry| (entry.0.routes)())
            .any(|route| route.path == format!("{PATH}/:message_id") && route.methods & 1 != 0)
        );
    }

    #[test]
    fn stand_in_rejects_null_policy_and_malformed_mentions() {
        let payload = json!({"body":"text","stand_in":{
            "device_id":"d","task_id":"t","role_id":"r","role_name":"name","message_id":"m"
        }});
        assert!(decode_body(payload.clone()).unwrap().validate().is_ok());
        for key in ["status", "publish_policy"] {
            let mut input = payload.clone();
            input["stand_in"][key] = Value::Null;
            assert!(decode_body(input).is_err());
        }
        let mut input = payload;
        input["mentions"] = json!([{"type":"user","id":"1"}]);
        assert!(decode_body(input).unwrap().validate().is_err());
    }

    #[test]
    fn stand_in_identities_match_the_recorded_reply() {
        let project = "5049883596412196850";
        let item = "WEWORK116DFF-88";
        let device = "0794cef0-5a69-4bc8-817e-2eee56efc01f";
        let task =
            "stand-in-issue-3ac1bc059859137f38bad976c977d8efa5ea3e3228f9faf61ccaf73ef58e8b95";
        let message = "1f16d6c82434ff4d91be0eaf260e6bbf1681273a886c2f518fb3e24c73893466";
        assert_eq!(
            format!("stand-in:86:{}", sha256_hex(b"@primary")),
            "stand-in:86:364e7a1ad564dfe15b0d8650601064dca679e5fba89087a183ea1d57b409ae7d"
        );
        assert_eq!(
            public_reply_key(project, item, device, task, message),
            "b2773d59596f8d1951711d3d6313e69c7cfa18906695be712b8a59a9d36f2747"
        );
    }

    #[test]
    fn mysql_literal_matches_pymysql_escaping() {
        assert_eq!(
            mysql_literal("{\"summary\": \"\\u6211\", \"quote\": \"'\"}"),
            "'{\\\"summary\\\": \\\"\\\\u6211\\\", \\\"quote\\\": \\\"\\'\\\"}'"
        );
    }

    #[test]
    fn comment_response_matches_the_recorded_projection() {
        let view = json!({
            "messageId": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
            "content": "body",
            "sender": {"type": "agent", "id": "stand-in:86:abc", "name": "我的助理"},
            "sequenceNumber": 5582,
            "replyToMessageId": null,
            "rootMessageId": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
            "metadata": {"execution_dispatch": "comment_only"},
            "actorUserId": "86",
            "actorDisplayName": "hongyu9",
            "generationSource": "ai",
            "publicationSource": "ai",
            "confirmationState": "pending",
            "traceRef": "c4e39dcdd68087a1422669d2a3a30ee22a1dcbae8aeb50ab3043e182e9045051",
            "traceState": "restricted",
            "createdAt": "2026-12-04T03:35:06+00:00",
            "updatedAt": "2026-12-04T03:35:06+00:00",
        });
        assert_eq!(
            activity_comment_response(&view),
            json!({
                "id": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
                "body": "body",
                "author": "我的助理",
                "web_url": null,
                "created_at": "2026-12-04T03:35:06Z",
                "updated_at": "2026-12-04T03:35:06Z",
                "sequence_number": 5582,
                "reply_to_comment_id": null,
                "root_comment_id": "c45f57ba-1e9f-48f7-9c77-5920f3dd926c",
                "mentions": [],
                "stand_in_reply_to": null,
                "actor_user_id": "86",
                "actor_display_name": "hongyu9",
                "generation_source": "ai",
                "publication_source": "ai",
                "confirmation_state": "pending",
                "trace_ref": "c4e39dcdd68087a1422669d2a3a30ee22a1dcbae8aeb50ab3043e182e9045051",
                "trace_state": "restricted",
            })
        );
    }

    #[test]
    fn response_timestamps_use_pydantic_utc_rfc3339() {
        for (source, expected) in [
            ("2026-12-04T03:35:06+00:00", "2026-12-04T03:35:06Z"),
            (
                "2026-12-04T03:35:06.120000+00:00",
                "2026-12-04T03:35:06.120Z",
            ),
            (
                "2026-12-04T03:35:06.123456+00:00",
                "2026-12-04T03:35:06.123456Z",
            ),
            ("2026-12-04T03:35:06+05:30", "2026-12-04T03:35:06+05:30"),
        ] {
            assert_eq!(utc_rfc3339_z(&json!(source)), json!(expected));
        }
    }
}
