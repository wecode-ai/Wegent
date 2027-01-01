// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/wework-runtime` project-chat events.
//!
//! Source: `app/api/ws/wework_runtime_namespace.py` (`on_project_chat_subscribe`,
//! `on_project_chat_unsubscribe`, `on_project_chat_message_send`,
//! `on_project_chat_agent_start`, `on_project_chat_agent_failed`,
//! `on_project_chat_comment_execute`) and `app/services/project_chat/service.py`
//! (`subscribe`, `send`, `start_agent_response`, `fail_agent_response`,
//! `_require_scope`).
//!
//! `comment:execute` checks the saved comment and resolves its Issue execution
//! before queueing a turn or guiding an active collaboration session.
//!
//! Mention delivery and durable stand-in wakeups share the comment transaction.

use crate::background_jobs::robot::QueueContext;
use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;

use brz_socket_io::{ClientError, Reply};
use serde_json::{Map, Value, json};

use super::project_chat_mentions::Mention;
use super::project_chat_messages::{
    InsertMessage, existing_agent_response, insert_message, load_active_agent_response, load_agent,
    load_message_by_id, load_messages, load_trigger, load_user_message, message_view_with_actor,
    metadata_map, project_task_exists, runtime_activity_key, shared_message_payload,
    update_message, utc_isoformat_micros, uuid4, validate_agent,
};
use crate::board_snapshot::repository::{BoardSnapshotRepository, ProjectAccess, has_permission};
use crate::loop_item_pages::PageIssue;
use crate::loop_tasks::{assignment_repository, loop_repository::LoopItemRepository};
use crate::socketio::device_lifecycle::publish_room_event;
use crate::socketio::device_runtime_event::{
    PROJECT_CHAT_CREATED_EVENT, RUNTIME_NAMESPACE, project_chat_room,
};
use crate::socketio::runtime::SocketRuntime;

#[path = "project_chat_reply.rs"]
mod reply;
#[path = "project_chat_send.rs"]
mod sending;
use sending::send_message;
#[cfg(test)]
pub(crate) use sending::verify_concurrent_send;

/// `PROJECT_CHAT_SEND`'s defaults and bounds.
const CONTENT_MAX: usize = 100_000;
const IDENTIFIER_MAX: usize = 64;
const DEFAULT_LIMIT: i64 = 200;
const LIMIT_MAX: i64 = 500;
/// The normalized camelCase payload (`project_chat_payload`).
fn payload(data: &Value) -> Map<String, Value> {
    let aliases = [
        ("clientMessageId", "client_message_id"),
        ("projectId", "project_id"),
        ("taskId", "task_id"),
        ("replyToMessageId", "reply_to_message_id"),
        ("triggerMessageId", "trigger_message_id"),
        ("afterSequence", "after_sequence"),
        ("messageId", "message_id"),
        ("messageIds", "message_ids"),
    ];
    let mut out = Map::new();
    let Some(object) = data.as_object() else {
        return out;
    };
    for (key, value) in object {
        let key = aliases
            .iter()
            .find(|(alias, _)| alias == key)
            .map_or(key.clone(), |(_, name)| (*name).to_string());
        out.insert(key, value.clone());
    }
    out
}

/// `project_chat_error` / `project_chat_exception_ack`'s ACK shape.
pub(crate) fn ack_error(code: &str, message: &str) -> Value {
    json!({"ok": false, "error": {"code": code, "message": message}})
}

/// The source `HTTPException`/validation mapping for one scope failure.
pub(super) enum ScopeError {
    NotFound(&'static str),
    Unavailable(&'static str),
    Forbidden(&'static str),
    Invalid(String),
}

impl ScopeError {
    pub(super) fn ack(&self) -> Value {
        match self {
            Self::NotFound(message) => ack_error("SCOPE_NOT_FOUND", message),
            Self::Unavailable(message) => ack_error("SCOPE_UNAVAILABLE", message),
            Self::Forbidden(message) => ack_error("SCOPE_FORBIDDEN", message),
            Self::Invalid(message) => ack_error("INVALID_MESSAGE", message),
        }
    }
}

/// Authorize the project and, for a task thread, the issue in that same project.
pub(super) async fn require_scope(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    user_id: i64,
    project_id: &str,
    task_id: Option<&str>,
    developer: bool,
) -> Result<(ProjectAccess, Option<PageIssue>), ScopeError> {
    let project_id = project_id
        .parse::<i64>()
        .map_err(|_| ScopeError::Invalid("project_id: Input should be a valid integer".into()))?;
    let access = BoardSnapshotRepository::new(mysql)
        .require_cloud_project_role(project_id, user_id as i32)
        .await
        .map_err(|error| {
            tracing::error!(%error, project_id, "project chat scope read failed");
            ScopeError::Unavailable("Project authorization is unavailable")
        })?
        .ok_or(ScopeError::NotFound("Cloud project not found"))?;
    if !has_permission(&access.role, "Viewer") {
        return Err(ScopeError::Forbidden("Insufficient permission"));
    }
    let mut external_issue = None;
    if let Some(task_id) = task_id {
        let missing = || ScopeError::NotFound("Project task not found");
        if matches!(access.project.task_provider().as_str(), "github" | "gitlab") {
            let missing_issue = || ScopeError::NotFound("TODO not found");
            let issue_project = LoopItemRepository::new(mysql)
                .find_external_project(task_id)
                .await
                .map_err(|_| missing_issue())?
                .ok_or_else(missing_issue)?;
            if issue_project.id != access.project.id {
                return Err(missing());
            }
            external_issue = Some(
                wegent_project_participation::issue_access::require_provider_issue_view(
                    wegent_project_coordination::project_issues::IssueStore {
                        mysql,
                        credential_key: &auth_config.jwt_key,
                    },
                    attachment_http,
                    &access,
                    task_id,
                    user_id as i32,
                )
                .await
                .map_err(|_| missing_issue())?,
            );
        } else {
            if !project_task_exists(mysql, &access.project.id, task_id).await {
                return Err(missing());
            }
            let item = assignment_repository::loop_item_access(mysql, task_id)
                .await
                .map_err(|_| missing())?
                .filter(|item| item.cloud_project_id == access.project.id)
                .ok_or_else(missing)?;
            if !wegent_project_participation::issue_access::can_view_item(
                mysql,
                &access,
                &item,
                user_id as i32,
            )
            .await
            .map_err(|_| missing())?
            {
                return Err(missing());
            }
        }
    }
    if developer && !has_permission(&access.role, "Developer") {
        return Err(ScopeError::Forbidden("Insufficient permission"));
    }
    Ok((access, external_issue))
}

/// Explicit invitations authorize only this Issue's public discussion.
async fn require_comment_scope(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    user_id: i64,
    project_id: &str,
    task_id: Option<&str>,
    developer: bool,
) -> Result<(ProjectAccess, Option<PageIssue>), ScopeError> {
    let failure = match require_scope(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        project_id,
        task_id,
        false,
    )
    .await
    {
        Ok((mut access, external_issue)) => {
            if let Some(issue_id) = task_id
                && access.role == "Viewer"
                && crate::loop_tasks::issue_invitation::permits_read(
                    mysql,
                    issue_id,
                    user_id as i32,
                )
                .await
                .map_err(|_| ScopeError::NotFound("Project task not found"))?
            {
                access.role = "IssueManager".into();
                access.workspace_id = None;
            }
            if developer
                && access.role != "IssueManager"
                && !has_permission(&access.role, "Developer")
            {
                return Err(ScopeError::Forbidden("Insufficient permission"));
            }
            return Ok((access, external_issue));
        }
        Err(failure) => failure,
    };
    if !matches!(failure, ScopeError::NotFound(_)) {
        return Err(failure);
    }
    let Some(task_id) = task_id else {
        return Err(failure);
    };
    if !crate::loop_tasks::issue_invitation::permits_read(mysql, task_id, user_id as i32)
        .await
        .map_err(|_| ScopeError::NotFound("Project task not found"))?
    {
        return Err(failure);
    }
    let item = crate::loop_tasks::assignment_repository::loop_item_access(mysql, task_id)
        .await
        .map_err(|_| ScopeError::NotFound("Project task not found"))?
        .filter(|item| item.cloud_project_id == project_id)
        .ok_or(ScopeError::NotFound("Project task not found"))?;
    let project: Option<crate::board_snapshot::repository::ProjectRow> = mysql.fetch_optional(
        format!("SELECT {} FROM loop_items WHERE loop_items.id = ? AND loop_items.resource_type = 'project'",
            crate::cloud_projects::LOOP_ITEMS_COLUMNS), (item.cloud_project_id.as_str(),)
    ).await.map_err(|_| ScopeError::NotFound("Project task not found"))?;
    Ok((
        ProjectAccess {
            project: project.ok_or(ScopeError::NotFound("Cloud project not found"))?,
            role: "IssueManager".into(),
            workspace_id: None,
        },
        None,
    ))
}

/// `on_project_chat_subscribe`.
pub(crate) async fn subscribe(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    runtime: &SocketRuntime,
    socket_id: &str,
    user_id: i64,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let request = match SubscribeRequest::parse(&payload(&data)) {
        Ok(request) => request,
        Err(message) => return Ok(Reply::payload(ack_error("INVALID_MESSAGE", &message))),
    };
    let (access, provider_issue) = match require_comment_scope(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        &request.project_id,
        request.task_id.as_deref(),
        false,
    )
    .await
    {
        Ok(scope) => scope,
        Err(scope) => return Ok(Reply::payload(scope.ack())),
    };
    let room = request.subscription_room();
    let issue = request.task_id.is_some();
    let invitation_only = |access: &ProjectAccess, provider_issue: &Option<PageIssue>| {
        access.role == "IssueManager"
            && provider_issue.is_none()
            && matches!(access.project.task_provider().as_str(), "github" | "gitlab")
    };
    let join = |room| {
        runtime
            .emitters()
            .join_rooms(wegent_socket_adapter::RUNTIME_NAMESPACE, socket_id, [room])
    };
    if invitation_only(&access, &provider_issue)
        && let Some(room) = &room
    {
        join(super::issue_room_access::invitation_room(room))?;
    }
    if issue
        && let Some(room) = &room
        && join(room.clone()).is_err()
    {
        return Ok(Reply::payload(ack_error(
            "DISCONNECTED",
            "Socket disconnected",
        )));
    }
    let rollback = |ack| {
        let reply = Reply::payload(ack);
        if issue && let Some(room) = &room {
            reply
                .leave(room.clone())
                .leave(super::issue_room_access::invitation_room(room))
        } else {
            reply
        }
    };
    let messages = match load_messages(
        mysql,
        user_id,
        &request.project_id,
        request.task_id.as_deref(),
        request.after_sequence,
        request.limit,
        request.message_ids.as_deref(),
    )
    .await
    {
        Ok(messages) => messages,
        Err(failure) => return Ok(rollback(failure)),
    };
    let latest_sequence = messages
        .last()
        .and_then(|message| message.get("sequenceNumber"))
        .and_then(Value::as_i64)
        .unwrap_or(request.after_sequence);
    let (final_access, final_issue) = match require_comment_scope(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        &request.project_id,
        request.task_id.as_deref(),
        false,
    )
    .await
    {
        Ok(scope) => scope,
        Err(scope) => return Ok(rollback(scope.ack())),
    };
    let reply = Reply::payload(json!({
        "ok": true,
        "result": { "messages": messages, "currentUserId": user_id.to_string(), "latestSequence": latest_sequence },
    }));
    match room {
        Some(room) if !issue => join(room)?,
        Some(room) if invitation_only(&final_access, &final_issue) => {
            join(super::issue_room_access::invitation_room(&room))?;
        }
        _ => {}
    }
    Ok(reply)
}

/// `ProjectChatSubscribe`.
struct SubscribeRequest {
    project_id: String,
    task_id: Option<String>,
    after_sequence: i64,
    limit: i64,
    message_ids: Option<Vec<String>>,
}

impl SubscribeRequest {
    fn parse(payload: &Map<String, Value>) -> Result<Self, String> {
        Ok(Self {
            project_id: required_identifier(payload, "project_id")?,
            task_id: optional_identifier(payload, "task_id")?,
            after_sequence: optional_i64(payload, "after_sequence").unwrap_or(0).max(0),
            message_ids: Self::exact_ids(payload)?,
            limit: if payload.contains_key("message_ids") {
                LIMIT_MAX
            } else {
                optional_i64(payload, "limit")
                    .unwrap_or(DEFAULT_LIMIT)
                    .clamp(1, LIMIT_MAX)
            },
        })
    }

    fn exact_ids(payload: &Map<String, Value>) -> Result<Option<Vec<String>>, String> {
        let single = optional_identifier(payload, "message_id")?;
        let Some(batch) = payload.get("message_ids") else {
            return Ok(single.map(|id| vec![id]));
        };
        let ids = batch
            .as_array()
            .filter(|ids| single.is_none() && !ids.is_empty() && ids.len() <= LIMIT_MAX as usize)
            .ok_or("invalid message_ids")?;
        ids.iter()
            .map(|id| {
                id.as_str()
                    .filter(|id| !id.is_empty() && id.len() <= IDENTIFIER_MAX)
                    .map(str::to_owned)
                    .ok_or_else(|| "invalid message_ids".to_owned())
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Some)
    }

    fn subscription_room(&self) -> Option<String> {
        // Exact reads authorize the message without changing an existing subscription.
        self.message_ids
            .is_none()
            .then(|| project_chat_room(&self.project_id, self.task_id.as_deref()))
    }
}

/// `on_project_chat_unsubscribe`.
pub(crate) async fn unsubscribe(data: Value) -> Result<Reply<Value>, ClientError> {
    let payload = payload(&data);
    let (Ok(project_id), task_id) = (
        required_identifier(&payload, "project_id"),
        optional_identifier(&payload, "task_id").unwrap_or(None),
    ) else {
        return Ok(Reply::payload(ack_error("INVALID_MESSAGE", "project_id")));
    };
    let room = project_chat_room(&project_id, task_id.as_deref());
    Ok(Reply::payload(json!({"ok": true}))
        .leave(room.clone())
        .leave(super::issue_room_access::invitation_room(&room)))
}

/// `on_project_chat_message_send`.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn send(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    runtime: &Arc<SocketRuntime>,
    user_id: i64,
    user_name: &str,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let request = match SendRequest::parse(&payload(&data)) {
        Ok(request) => request,
        Err(message) => return Ok(Reply::payload(ack_error("INVALID_MESSAGE", &message))),
    };
    let (access, _) = match require_comment_scope(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        &request.project_id,
        request.task_id.as_deref(),
        true,
    )
    .await
    {
        Ok(scope) => scope,
        Err(scope) => return Ok(Reply::payload(scope.ack())),
    };
    match send_message(
        mysql,
        redis,
        auth_config,
        attachment_http,
        issue_im_recipient,
        user_id,
        user_name,
        &request,
        &access,
    )
    .await
    {
        Ok((view, created)) => {
            if created {
                emit_created(redis, runtime, &view).await;
                if let Some(item_id) = request.task_id.as_deref() {
                    super::project_chat_snapshot::publish_item_change(
                        mysql, redis, runtime, item_id, user_id,
                    )
                    .await;
                }
            }
            Ok(Reply::payload(json!({
                "ok": true,
                "created": created,
                "clientMessageId": request.client_message_id,
                "result": view,
            })))
        }
        Err(ack) => Ok(Reply::payload(ack)),
    }
}

/// `ProjectChatSend`.
struct SendRequest {
    client_message_id: String,
    project_id: String,
    task_id: Option<String>,
    content: String,
    reply_to_message_id: Option<String>,
    model: Option<String>,
    mentions: Vec<Mention>,
}

impl SendRequest {
    fn parse(payload: &Map<String, Value>) -> Result<Self, String> {
        let content = required_string(payload, "content")?;
        if content.len() > CONTENT_MAX {
            return Err("content: String should have at most 100000 characters".into());
        }
        Ok(Self {
            client_message_id: required_identifier(payload, "client_message_id")?,
            project_id: required_identifier(payload, "project_id")?,
            task_id: optional_identifier(payload, "task_id")?,
            content,
            reply_to_message_id: optional_identifier(payload, "reply_to_message_id")?,
            model: optional_string(payload, "model"),
            mentions: Mention::parse(payload.get("mentions"))?,
        })
    }
}

/// `on_project_chat_agent_start`.
pub(crate) async fn agent_start(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    runtime: &Arc<SocketRuntime>,
    user_id: i64,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let request = match AgentStartRequest::parse(&payload(&data)) {
        Ok(request) => request,
        Err(message) => return Ok(Reply::payload(ack_error("INVALID_MESSAGE", &message))),
    };
    if let Err(scope) = require_scope(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        &request.project_id,
        request.task_id.as_deref(),
        true,
    )
    .await
    {
        return Ok(Reply::payload(scope.ack()));
    }
    match start_agent(mysql, user_id, &request).await {
        Ok(view) => {
            emit_created(redis, runtime, &view).await;
            Ok(Reply::payload(json!({"ok": true, "result": view})))
        }
        Err(ack) => Ok(Reply::payload(ack)),
    }
}

/// `ProjectChatAgentStart`.
pub(crate) struct AgentStartRequest {
    pub(crate) project_id: String,
    pub(crate) task_id: Option<String>,
    pub(crate) trigger_message_id: Option<String>,
    pub(crate) agent_id: String,
    pub(crate) runtime_device_id: String,
    pub(crate) runtime_task_id: String,
    pub(crate) _prompt: Option<String>,
    pub(crate) auto_retry: bool,
    pub(crate) model: Option<String>,
}

impl AgentStartRequest {
    fn parse(payload: &Map<String, Value>) -> Result<Self, String> {
        Ok(Self {
            project_id: required_identifier(payload, "project_id")?,
            task_id: optional_identifier(payload, "task_id")?,
            trigger_message_id: optional_identifier(payload, "trigger_message_id")?,
            agent_id: required_bounded(payload, "agent_id", 1, 128)?,
            runtime_device_id: required_bounded(payload, "runtime_device_id", 1, 255)?,
            runtime_task_id: required_bounded(payload, "runtime_task_id", 1, 255)?,
            _prompt: optional_string(payload, "prompt"),
            auto_retry: payload
                .get("auto_retry")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            model: optional_string(payload, "model"),
        })
    }
}

/// `start_agent_response`.
async fn start_agent(
    mysql: &MysqlService,
    user_id: i64,
    request: &AgentStartRequest,
) -> Result<Value, Value> {
    let agent = load_agent(mysql, &request.agent_id).await?;
    validate_agent(&agent, &request.project_id, user_id)?;
    let trigger = match &request.trigger_message_id {
        Some(trigger_id) => {
            let found = load_trigger(
                mysql,
                &request.project_id,
                request.task_id.as_deref(),
                trigger_id,
            )
            .await?;
            if found.is_none() {
                return Err(ack_error(
                    "MESSAGE_CONFLICT",
                    "AI response must be attached to its project chat message",
                ));
            }
            found
        }
        None => None,
    };
    if let Some(existing) = existing_agent_response(mysql, request).await? {
        if existing.status == "streaming" {
            let mut metadata = metadata_map(&existing);
            metadata.insert("run_status".into(), Value::String("running".into()));
            update_message(
                mysql,
                &existing,
                existing.message_type.as_str(),
                None,
                &metadata,
                Value::String("streaming".into()),
            )
            .await?;
            let refreshed = load_message_by_id(mysql, existing.id)
                .await?
                .ok_or_else(|| ack_error("INVALID_MESSAGE", "message refresh lost the row"))?;
            return message_view_with_actor(mysql, user_id, &refreshed).await;
        }
        return message_view_with_actor(mysql, user_id, &existing).await;
    }
    let message_id = uuid4();
    let run_id = uuid4();
    let mut metadata = Map::new();
    metadata.insert("run_id".into(), Value::String(run_id));
    metadata.insert("run_status".into(), Value::String("running".into()));
    metadata.insert("auto_retry".into(), Value::Bool(request.auto_retry));
    metadata.insert("started_by_user_id".into(), Value::from(user_id));
    if let Some(model) = &request.model {
        metadata.insert("model".into(), Value::String(model.clone()));
    }
    let trigger_id = request.trigger_message_id.as_deref().unwrap_or_default();
    let reply_to = trigger
        .as_ref()
        .map(|row| row.message_id.clone())
        .unwrap_or_default();
    let root = trigger
        .as_ref()
        .map(|row| {
            if row.thread_root_message_id.is_empty() {
                row.message_id.clone()
            } else {
                row.thread_root_message_id.clone()
            }
        })
        .unwrap_or_default();
    let activity_key = runtime_activity_key(
        &request.runtime_device_id,
        &request.runtime_task_id,
        trigger_id,
    );
    let id = insert_message(
        mysql,
        &InsertMessage {
            message_id: &message_id,
            client_message_id: &message_id,
            project_id: &request.project_id,
            task_id: request.task_id.as_deref().unwrap_or_default(),
            sender_type: "agent",
            sender_id: &agent.id,
            sender_name: &agent.sender_name(),
            message_type: "agent_chunk",
            content: "",
            metadata: Value::Object(metadata),
            trigger_message_id: trigger_id,
            reply_to_message_id: &reply_to,
            thread_root_message_id: &root,
            agent_id: &request.agent_id,
            runtime_device_id: &request.runtime_device_id,
            runtime_task_id: &request.runtime_task_id,
            runtime_activity_key: activity_key.as_deref().unwrap_or_default(),
            status: "streaming",
        },
    )
    .await?;
    let row = load_message_by_id(mysql, id)
        .await?
        .ok_or_else(|| ack_error("INVALID_MESSAGE", "message refresh lost the row"))?;
    message_view_with_actor(mysql, user_id, &row).await
}

/// `on_project_chat_agent_failed`.
pub(crate) async fn agent_failed(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    runtime: &Arc<SocketRuntime>,
    user_id: i64,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let request = match AgentFailureRequest::parse(&payload(&data)) {
        Ok(request) => request,
        Err(message) => return Ok(Reply::payload(ack_error("INVALID_MESSAGE", &message))),
    };
    if let Err(scope) = require_scope(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        &request.project_id,
        request.task_id.as_deref(),
        true,
    )
    .await
    {
        return Ok(Reply::payload(scope.ack()));
    }
    match fail_agent(mysql, user_id, &request).await {
        Ok(view) => {
            emit_created(redis, runtime, &view).await;
            Ok(Reply::payload(json!({"ok": true, "result": view})))
        }
        Err(ack) => Ok(Reply::payload(ack)),
    }
}

/// `ProjectChatAgentFailure`.
pub(crate) struct AgentFailureRequest {
    pub(crate) project_id: String,
    pub(crate) task_id: Option<String>,
    pub(crate) message_id: String,
    pub(crate) error: Option<String>,
}

impl AgentFailureRequest {
    fn parse(payload: &Map<String, Value>) -> Result<Self, String> {
        Ok(Self {
            project_id: required_identifier(payload, "project_id")?,
            task_id: optional_identifier(payload, "task_id")?,
            message_id: required_identifier(payload, "message_id")?,
            error: optional_string(payload, "error"),
        })
    }
}

/// `fail_agent_response`.
async fn fail_agent(
    mysql: &MysqlService,
    user_id: i64,
    request: &AgentFailureRequest,
) -> Result<Value, Value> {
    let Some(row) = load_active_agent_response(mysql, request).await? else {
        return Err(ack_error("SCOPE_NOT_FOUND", "Active AI response not found"));
    };
    let trigger = if row.trigger_message_id.is_empty() {
        None
    } else {
        load_user_message(mysql, &row.trigger_message_id, user_id).await?
    };
    let started_by_user = row.trigger_message_id.is_empty()
        && row
            .metadata()
            .get("started_by_user_id")
            .and_then(Value::as_i64)
            == Some(user_id);
    if trigger.is_none() && !started_by_user {
        return Err(ack_error(
            "SCOPE_FORBIDDEN",
            "Only the sender can fail this AI response",
        ));
    }
    let message = request.error.clone().unwrap_or_default();
    let content = if row.content.is_empty() && !message.is_empty() {
        Some(message.as_str())
    } else {
        None
    };
    let mut metadata = metadata_map(&row);
    metadata.insert("run_status".into(), Value::String("failed".into()));
    metadata.insert("activity_at".into(), Value::String(utc_isoformat_micros()));
    update_message(
        mysql,
        &row,
        "text",
        content,
        &metadata,
        Value::String("failed".into()),
    )
    .await?;
    let refreshed = load_message_by_id(mysql, row.id)
        .await?
        .ok_or_else(|| ack_error("INVALID_MESSAGE", "message refresh lost the row"))?;
    message_view_with_actor(mysql, user_id, &refreshed).await
}

/// `on_project_chat_comment_execute`'s migrated scope check.
pub(crate) async fn comment_execute(
    state: &QueueContext,
    task_store: &Arc<dyn TaskStore>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    attachment_http: &brz_http::Client,
    runtime: &Arc<SocketRuntime>,
    user_id: i64,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let payload = payload(&data);
    let (Ok(project_id), Ok(task_id), Ok(trigger_id)) = (
        required_identifier(&payload, "project_id"),
        required_identifier(&payload, "task_id"),
        required_identifier(&payload, "trigger_message_id"),
    ) else {
        return Ok(Reply::payload(ack_error(
            "INVALID_MESSAGE",
            "invalid payload",
        )));
    };
    if let Err(scope) = require_scope(
        &state.mysql,
        &state.auth,
        attachment_http,
        user_id,
        &project_id,
        Some(&task_id),
        true,
    )
    .await
    {
        return Ok(Reply::payload(scope.ack()));
    }
    match super::project_chat_comment::enqueue_root(
        state,
        task_store,
        socketio_rpc,
        user_id,
        &project_id,
        &task_id,
        &trigger_id,
        &payload,
    )
    .await
    {
        Ok((result, created)) => {
            if created {
                for message in &result {
                    emit_created(state.redis.as_ref(), runtime, message).await;
                }
            }
            Ok(Reply::payload(json!({"ok": true, "result": result})))
        }
        Err(ack) => {
            tracing::warn!(
                task_id,
                trigger_id,
                user_id,
                error_code = ack["error"]["code"].as_str().unwrap_or("unknown"),
                "Project chat comment execution was rejected"
            );
            Ok(Reply::payload(ack))
        }
    }
}

/// `sio.emit(PROJECT_CHAT_CREATED_EVENT, message, room=...)`.
async fn emit_created(redis: Option<&RedisService>, runtime: &Arc<SocketRuntime>, view: &Value) {
    let project_id = view
        .get("projectId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let task_id = view.get("taskId").and_then(Value::as_str);
    let room = project_chat_room(project_id, task_id);
    let shared = shared_message_payload(view);
    if let Err(error) = runtime
        .emitters()
        .project_chat_message(&room, false, &shared)
        .await
    {
        tracing::warn!(%error, room, "project chat local delivery failed");
    }
    publish_room_event(
        redis,
        PROJECT_CHAT_CREATED_EVENT,
        &shared,
        RUNTIME_NAMESPACE,
        &room,
    )
    .await;
}

/// A required bounded identifier field.
pub(crate) fn required_identifier(
    payload: &Map<String, Value>,
    key: &str,
) -> Result<String, String> {
    required_bounded(payload, key, 1, IDENTIFIER_MAX)
}

/// An optional bounded identifier field.
pub(crate) fn optional_identifier(
    payload: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, String> {
    match payload.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.len() <= IDENTIFIER_MAX => Ok(Some(value.clone())),
        Some(_) => Err(format!("{key}: invalid identifier")),
    }
}

/// A required bounded string field.
pub(crate) fn required_bounded(
    payload: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<String, String> {
    match payload.get(key).and_then(Value::as_str) {
        Some(value) if value.len() >= min && value.len() <= max => Ok(value.to_string()),
        _ => Err(format!("{key}: Field required")),
    }
}

/// A required free string field with the content bound.
pub(crate) fn required_string(payload: &Map<String, Value>, key: &str) -> Result<String, String> {
    match payload.get(key).and_then(Value::as_str) {
        Some(value) if !value.is_empty() => Ok(value.to_string()),
        _ => Err(format!("{key}: Field required")),
    }
}

/// An optional free string field.
pub(crate) fn optional_string(payload: &Map<String, Value>, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

/// An optional SQL integer.
pub(crate) fn optional_i64(payload: &Map<String, Value>, key: &str) -> Option<i64> {
    match payload.get(key)? {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

pub(crate) async fn permits_comment(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    user_id: i64,
    project_id: &str,
    issue_id: &str,
) -> bool {
    require_comment_scope(
        mysql,
        auth_config,
        attachment_http,
        user_id,
        project_id,
        Some(issue_id),
        false,
    )
    .await
    .is_ok()
}

#[cfg(test)]
mod tests;
