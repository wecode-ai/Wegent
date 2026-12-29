// SPDX-License-Identifier: Apache-2.0

//! Issue comments from people, bound assistants and owned automation devices.

use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_mysql::{MysqlResult, MysqlRow, MysqlTransaction};
use brz_redis::RedisService;
use serde::Deserialize;
use serde_json::{Value, json};
use wegent_identity::auth::UserRow;
use wegent_identity::flexible_auth::DeferredFlexibleUser;
use wegent_project_coordination::cloud_projects::{
    cloud_project_not_found, members, parse_project_id, role_for_priority,
};
use wegent_project_coordination::loop_tasks::issue_invitation::permits_read_on;
use wegent_project_coordination::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;
use wegent_project_coordination::loop_tasks::loop_repository::is_related_item_on;
use wegent_project_coordination::project_chat_message::{
    MessageRow, message_view, shared_message_payload,
};

use super::push::publish_created_message;
use super::repository::{
    TaskNodeRow, access_point_on, advance_content_revision, lock_scope_task, mysql_literal,
    project_access_details_on, protect_runner_binding, record_sources_on, sha256_hex,
};
use super::{
    ActivityCommentCreate, Saved, automation_journal, bounded, finish_publication, internal_detail,
    publication_response, validation_error,
};
use crate::config::AuthConfig;
use crate::http_compat::FastApiError;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AutomationPublicationSource {
    device_id: String,
    task_id: String,
}

impl AutomationPublicationSource {
    fn validate(&self) -> Result<(), FastApiError> {
        for (field, value) in [
            ("automation_source.device_id", &self.device_id),
            ("automation_source.task_id", &self.task_id),
        ] {
            bounded(value, 1, 255, field)?;
            if value.trim().is_empty() || value.chars().any(|ch| ch.is_ascii_control()) {
                return Err(validation_error(
                    field,
                    "Invalid automation source identifier",
                ));
            }
        }
        Ok(())
    }

    fn publication(&self, owner_user_id: i32, device_record_id: i64) -> Value {
        json!({
            "device_owned": true,
            "owner_user_id": owner_user_id,
            "device_record_id": device_record_id,
            "device_id": self.device_id,
            "task_id": self.task_id,
        })
    }
}

mod board;
pub(crate) use board::{BoardComment, board_comment, stage_board_comment, valid_board_source};

enum Publication {
    Inserted(Saved, Vec<crate::issue_notification::Notification>),
    Existing(Value),
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn publish(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    socketio_redis: Option<&RedisService>,
    auth: &AuthConfig,
    http: &brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    principal: DeferredFlexibleUser,
    input: &ActivityCommentCreate,
) -> Result<Value, FastApiError> {
    if let Some(source) = &input.automation_source {
        source.validate()?;
    }
    let client_id = match &input.client_message_id {
        Some(id) => id.clone(),
        None => crate::wework_auth_tokens::uuid4_hex()?,
    };
    let scope = CommentScope {
        project_id,
        project_number: parse_project_id(project_id)?,
        item_id,
    };
    let result = super::write::persist!(mysql, principal, async |transaction, user| {
        Ok(write_on(transaction, (auth, http), &scope, user, input, &client_id).await??)
    })
    .await?;
    match result {
        Publication::Inserted(saved, notifications) => {
            crate::issue_notification::deliver(mysql, redis, socketio_redis, notifications);
            finish_publication(mysql, redis, socketio_redis, item_id, saved).await
        }
        Publication::Existing(view) => {
            publish_created_message(socketio_redis.or(redis), &view).await;
            Ok(publication_response(&view))
        }
    }
}

pub(super) struct CommentScope<'a> {
    pub(super) project_id: &'a str,
    pub(super) project_number: i64,
    pub(super) item_id: &'a str,
}

pub(super) struct AuthorizedScope {
    pub(super) item: Option<TaskNodeRow>,
    pub(super) project: Option<members::ProjectEntityRow>,
    pub(super) external: bool,
}

fn is_external(project: &members::ProjectEntityRow) -> bool {
    project
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.0.value.as_ref())
        .and_then(|metadata| metadata.task_provider.as_deref())
        .is_some_and(|provider| matches!(provider, "github" | "gitlab"))
}

pub(super) async fn authorize_scope_on<T: MysqlTransaction>(
    transaction: &mut T,
    scope: &CommentScope<'_>,
    user: &UserRow,
    provider: (&AuthConfig, &brz_http::RequestHttp<'_>),
) -> MysqlResult<Result<AuthorizedScope, FastApiError>> {
    let user_id = user.id;
    let Some(point) =
        access_point_on(&mut &mut *transaction, scope.project_number, user_id).await?
    else {
        let Some(item) = lock_scope_task(transaction, scope.item_id, scope.project_id).await?
        else {
            return Ok(Err(issue_not_found()));
        };
        // The invitation query verifies the active project and workspace.
        return if permits_read_on(&mut &mut *transaction, scope.item_id, user_id).await? {
            let project =
                members::project_entity_on(&mut &mut *transaction, scope.project_number).await?;
            let external = project.as_ref().is_some_and(is_external);
            Ok(Ok(AuthorizedScope {
                item: Some(item),
                project,
                external,
            }))
        } else {
            Ok(Err(cloud_project_not_found()))
        };
    };
    record_sources_on(
        &mut &mut *transaction,
        scope.project_number,
        user_id,
        point.workspace_id,
    )
    .await?;
    let Some(project) =
        members::project_entity_on(&mut &mut *transaction, scope.project_number).await?
    else {
        return Ok(Err(cloud_project_not_found()));
    };
    if !role_for_priority(point.priority)
        .is_some_and(|role| members::has_permission(role, "Viewer"))
    {
        return Ok(Err(insufficient_permission()));
    }
    if is_external(&project) {
        if let Err(error) = super::read::visible_external(
            &mut &mut *transaction,
            provider.0,
            provider.1,
            scope.project_id,
            scope.item_id,
            user_id,
            Some(&user.user_name),
        )
        .await
        {
            return Ok(Err(error));
        }
        let item = lock_scope_task(transaction, scope.item_id, scope.project_id).await?;
        if !role_for_priority(point.priority)
            .is_some_and(|role| members::has_permission(role, "Developer"))
            && (item.is_none()
                || !permits_read_on(&mut &mut *transaction, scope.item_id, user_id).await?)
        {
            return Ok(Err(insufficient_permission()));
        }
        return Ok(Ok(AuthorizedScope {
            item,
            project: Some(project),
            external: true,
        }));
    }
    let Some(item) = lock_scope_task(transaction, scope.item_id, scope.project_id).await? else {
        return Ok(Err(issue_not_found()));
    };
    let Some(access) =
        project_access_details_on(&mut &mut *transaction, scope.project_number, user_id).await?
    else {
        return Ok(Err(cloud_project_not_found()));
    };
    let Some(role) = role_for_priority(access.priority) else {
        return Ok(Err(insufficient_permission()));
    };
    if !members::has_permission(role, "Developer") {
        return if permits_read_on(&mut &mut *transaction, scope.item_id, user_id).await? {
            Ok(Ok(AuthorizedScope {
                item: Some(item),
                project: Some(project),
                external: false,
            }))
        } else {
            Ok(Err(insufficient_permission()))
        };
    }
    let project_default = project
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.0.value.as_ref())
        .and_then(|metadata| metadata.default_issue_security.as_deref());
    let item_security = item
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.0.get("security_level"))
        .and_then(Value::as_str);
    if !members::has_permission(role, "Maintainer")
        && issue_is_related_only(item_security, project_default)
        && !is_related_item_on(&mut &mut *transaction, scope.item_id, user_id).await?
    {
        return Ok(Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "TODO not found",
        )));
    }
    Ok(Ok(AuthorizedScope {
        item: Some(item),
        project: Some(project),
        external: false,
    }))
}

fn issue_is_related_only(override_security: Option<&str>, default_security: Option<&str>) -> bool {
    match override_security {
        Some("related") => true,
        Some("open") => false,
        _ => default_security == Some("related"),
    }
}

async fn write_on<T: MysqlTransaction>(
    transaction: &mut T,
    provider: (&AuthConfig, &brz_http::RequestHttp<'_>),
    scope: &CommentScope<'_>,
    user: &UserRow,
    input: &ActivityCommentCreate,
    client_id: &str,
) -> MysqlResult<Result<Publication, FastApiError>> {
    // Caller-supplied IDs are scoped to the user across Issues. Serialize
    // those requests before acquiring any Issue lock.
    let supplied_client_id = input.client_message_id.is_some();
    if supplied_client_id {
        let actor: Option<MysqlRow> = transaction
            .fetch_optional(
                format!(
                    "SELECT id FROM users WHERE id = {} AND is_active IS true FOR UPDATE",
                    user.id
                ),
                (),
            )
            .await?;
        if actor.is_none() {
            return Ok(Err(FastApiError::unauthorized(
                "Could not validate credentials",
            )));
        }
    }
    let AuthorizedScope {
        item,
        project,
        external,
    } = match authorize_scope_on(transaction, scope, user, provider).await? {
        Ok(item) => item,
        Err(error) => return Ok(Err(error)),
    };
    if let Err(error) = super::mentions::validate_agents(
        transaction,
        scope.project_id,
        scope.item_id,
        user.id,
        &input.mentions,
        external,
    )
    .await?
    {
        return Ok(Err(error));
    }
    let mut metadata = json!({"mentions":input.mentions});
    if let Some(source) = &input.assistant_source {
        metadata["assistant_publication"] = match super::assistant::verified(
            transaction,
            user.id,
            scope.project_id,
            scope.item_id,
            source,
        )
        .await?
        {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
    } else if let Some(source) = &input.automation_source {
        let Some(device) = wegent_device_identity::resolve_owned_device_alias_on(
            &mut &mut *transaction,
            i64::from(user.id),
            &source.device_id,
        )
        .await?
        else {
            return Ok(Err(FastApiError::forbidden(
                "Automation publication source is unavailable",
            )));
        };
        metadata["automation_publication"] = source.publication(user.id, device.id);
    }
    if let Some(existing) =
        existing_message_on(transaction, user.id, client_id, supplied_client_id).await?
    {
        return Ok(
            existing_view(existing, scope, &metadata, &input.body, &user.user_name)
                .map(Publication::Existing),
        );
    }
    let reply = match reply_context_on(
        transaction,
        scope.project_id,
        scope.item_id,
        input.reply_to_comment_id.as_deref(),
    )
    .await?
    {
        Ok(reply) => reply,
        Err(error) => return Ok(Err(error)),
    };
    let recipient = if reply.message_id.is_empty() {
        None
    } else {
        stand_in_recipient_on(transaction, &reply.message_id).await?
    };
    super::mentions::apply_dispatch(&mut metadata, recipient);
    let message_id = match crate::wework_auth_tokens::uuid4_hex() {
        Ok(id) => id,
        Err(_) => return Ok(Err(internal_detail())),
    };
    // Load the publication's Issue entity. The update uses the row from the
    // locking read so an older transaction snapshot cannot replace newer metadata.
    let issue: Option<super::mentions::Issue> = if external {
        None
    } else {
        transaction
            .fetch_optional(
                format!(
                    "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items \
                 WHERE loop_items.id = {} AND loop_items.resource_type IN ('task')",
                    mysql_literal(scope.item_id)
                ),
                (),
            )
            .await?
    };
    let provider_name = project
        .as_ref()
        .and_then(|p| p.metadata.as_ref())
        .and_then(|metadata| metadata.0.value.as_ref())
        .and_then(|metadata| metadata.task_provider.as_deref());
    if issue.is_some() && provider_name != Some("dingtalk_aitable") {
        automation_journal::enqueue_on(
            transaction,
            scope.project_id,
            scope.item_id,
            &message_id,
            wegent_project_coordination::project_chat_message::automation_depth_source(
                "user", &metadata,
            ) == "ai",
        )
        .await?;
    }
    let remote = external.then_some(super::external::ExternalIssue {
        auth: provider.0,
        http: provider.1,
        project_id: scope.project_id,
        item_id: scope.item_id,
    });
    let pending = match super::mentions::stage_as(
        transaction,
        scope.project_id,
        scope.item_id,
        user,
        &user.user_name,
        &input.body,
        metadata["mentions"]
            .as_array()
            .expect("normalized mentions"),
        super::mentions::Audience::Discussion,
        reply.preview.as_deref(),
        &message_id,
        issue.as_ref(),
        project.as_ref(),
        remote.as_ref(),
    )
    .await?
    {
        Ok(v) => v,
        Err(e) => return Ok(Err(e)),
    };
    let indexed = item.is_some();
    if let Some(item) = item {
        update_issue_on(
            transaction,
            item,
            scope.item_id,
            user.id,
            &message_id,
            &input.body,
        )
        .await?;
    }
    pending.advance(transaction, scope.item_id).await?;
    let message = NewMessage {
        scope,
        message_id: &message_id,
        client_id,
        user_id: user.id,
        user_name: &user.user_name,
        body: &input.body,
        reply: &reply,
        metadata,
    };
    let saved = transaction.execute(message.insert_statement(), ()).await?;
    let notifications = pending.flush(transaction).await?;
    Ok(Ok(Publication::Inserted(
        if indexed {
            Saved::Inserted {
                id: saved.last_insert_id as i64,
            }
        } else {
            Saved::RemoteOnly {
                id: saved.last_insert_id as i64,
            }
        },
        notifications,
    )))
}

fn insufficient_permission() -> FastApiError {
    FastApiError::forbidden("Insufficient permission")
}

fn issue_not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Project task not found")
}

const MESSAGE_COLUMNS: &[&str] = &[
    "id",
    "message_id",
    "client_message_id",
    "project_id",
    "task_id",
    "sender_type",
    "sender_id",
    "sender_name",
    "message_type",
    "content",
    "metadata",
    "trigger_message_id",
    "reply_to_message_id",
    "thread_root_message_id",
    "agent_id",
    "runtime_device_id",
    "runtime_task_id",
    "runtime_activity_key",
    "status",
    "created_at",
    "updated_at",
    "deleted_at",
];

fn select_message(filter: &str) -> String {
    let projection = MESSAGE_COLUMNS
        .iter()
        .map(|name| format!("project_chat_messages.{name} AS project_chat_messages_{name}"))
        .collect::<Vec<_>>()
        .join(", ");
    format!("SELECT {projection} FROM project_chat_messages WHERE {filter} LIMIT 1")
}

async fn existing_message_on<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i32,
    client_id: &str,
    current_read: bool,
) -> MysqlResult<Option<MessageRow>> {
    let filter = format!(
        "project_chat_messages.sender_type = 'user' AND project_chat_messages.sender_id = '{user_id}' \
         AND project_chat_messages.client_message_id = {}",
        mysql_literal(client_id),
    );
    let mut statement = select_message(&filter);
    if current_read {
        statement.push_str(" FOR UPDATE");
    }
    let row: Option<MysqlRow> = transaction.fetch_optional(statement, ()).await?;
    row.map(|row| -> MysqlResult<MessageRow> {
        Ok(MessageRow {
            id: row.get_required("project_chat_messages_id")?,
            message_id: row.get_required("project_chat_messages_message_id")?,
            client_message_id: row.get_required("project_chat_messages_client_message_id")?,
            project_id: row.get_required("project_chat_messages_project_id")?,
            task_id: row.get_required("project_chat_messages_task_id")?,
            sender_type: row.get_required("project_chat_messages_sender_type")?,
            sender_id: row.get_required("project_chat_messages_sender_id")?,
            sender_name: row.get_required("project_chat_messages_sender_name")?,
            message_type: row.get_required("project_chat_messages_message_type")?,
            content: row.get_required("project_chat_messages_content")?,
            metadata: row.get("project_chat_messages_metadata")?,
            trigger_message_id: row.get_required("project_chat_messages_trigger_message_id")?,
            reply_to_message_id: row.get_required("project_chat_messages_reply_to_message_id")?,
            thread_root_message_id: row
                .get_required("project_chat_messages_thread_root_message_id")?,
            agent_id: row.get_required("project_chat_messages_agent_id")?,
            runtime_device_id: row.get_required("project_chat_messages_runtime_device_id")?,
            runtime_task_id: row.get_required("project_chat_messages_runtime_task_id")?,
            status: row.get_required("project_chat_messages_status")?,
            created_at: row.get_required("project_chat_messages_created_at")?,
            updated_at: row.get_required("project_chat_messages_updated_at")?,
        })
    })
    .transpose()
}

fn existing_view(
    existing: MessageRow,
    scope: &CommentScope<'_>,
    publication: &Value,
    body: &str,
    actor_name: &str,
) -> Result<Value, FastApiError> {
    let conflict = |detail| FastApiError::detail(StatusCode::CONFLICT, detail);
    if existing.project_id != scope.project_id || existing.task_id != scope.item_id {
        return Err(conflict(
            "client_message_id already belongs to another conversation",
        ));
    }
    let metadata = existing.metadata();
    if metadata["assistant_publication"] != publication["assistant_publication"]
        || metadata["automation_publication"] != publication["automation_publication"]
    {
        return Err(conflict("client_message_id has another publication source"));
    }
    if (!publication["assistant_publication"].is_null()
        || !publication["automation_publication"].is_null())
        && existing.content != body
    {
        return Err(conflict(
            "client_message_id has different publication content",
        ));
    }
    let mut view = message_view(&existing);
    view["actorUserId"] = json!(existing.sender_id);
    view["actorDisplayName"] = json!(actor_name);
    Ok(shared_message_payload(&view))
}

#[derive(Default)]
pub(super) struct ReplyContext {
    pub(super) message_id: String,
    pub(super) root_id: String,
    pub(super) preview: Option<String>,
}

pub(super) async fn reply_context_on<T: MysqlTransaction>(
    transaction: &mut T,
    project_id: &str,
    item_id: &str,
    reply_id: Option<&str>,
) -> MysqlResult<Result<ReplyContext, FastApiError>> {
    let Some(reply_id) = reply_id else {
        return Ok(Ok(ReplyContext::default()));
    };
    let filter = format!(
        "project_chat_messages.message_id = {} AND project_chat_messages.project_id = {} \
         AND (project_chat_messages.deleted_at IS NULL OR project_chat_messages.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))",
        mysql_literal(reply_id),
        mysql_literal(project_id),
    );
    let Some(row): Option<MysqlRow> = transaction
        .fetch_optional(select_message(&filter), ())
        .await?
    else {
        return Ok(Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "reply target message not found",
        )));
    };
    let task_id: String = row.get_required("project_chat_messages_task_id")?;
    if task_id != item_id {
        return Ok(Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "reply target belongs to a different task thread",
        )));
    }
    let content: String = row.get_required("project_chat_messages_content")?;
    let root_id: String = row.get_required("project_chat_messages_thread_root_message_id")?;
    Ok(Ok(ReplyContext {
        message_id: reply_id.to_owned(),
        preview: Some(super::mentions::excerpt(&content)),
        root_id: if root_id.is_empty() {
            reply_id.to_owned()
        } else {
            root_id
        },
    }))
}

async fn stand_in_recipient_on(
    transaction: &mut impl MysqlTransaction,
    reply_id: &str,
) -> MysqlResult<Option<Value>> {
    let filter = format!(
        "project_chat_messages.message_id = {} AND project_chat_messages.sender_type = 'agent'",
        mysql_literal(reply_id)
    );
    let Some(row): Option<MysqlRow> = transaction
        .fetch_optional(select_message(&filter), ())
        .await?
    else {
        return Ok(None);
    };
    let Some(metadata) = row.get::<brz_mysql::Json<Value>>("project_chat_messages_metadata")?
    else {
        return Ok(None);
    };
    let identity = &metadata.0["stand_in"];
    let Some(user_id) = identity["user_id"].as_i64() else {
        return Ok(None);
    };
    let name: String = row.get_required("project_chat_messages_sender_name")?;
    Ok(Some(
        json!({"user_id":user_id,"role_id":identity["role_id"],"name":name}),
    ))
}

async fn update_issue_on<T: MysqlTransaction>(
    transaction: &mut T,
    item: TaskNodeRow,
    item_id: &str,
    user_id: i32,
    message_id: &str,
    content: &str,
) -> MysqlResult<()> {
    let mut metadata = item
        .metadata
        .map(|json| json.0)
        .unwrap_or_else(|| json!({}));
    wegent_project_coordination::project_issues::update_change_request_source(
        &mut metadata,
        &format!("activity:{message_id}"),
        content,
    );
    let mut metadata = metadata.as_object().cloned().unwrap_or_default();
    advance_content_revision(&mut metadata);
    let revision = metadata["content_revision"].clone();
    let mut reads = metadata
        .get("read_revisions")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    reads.insert(user_id.to_string(), revision);
    metadata.insert("read_revisions".into(), Value::Object(reads));
    protect_runner_binding(transaction, item_id, &mut metadata).await?;
    let serialized = crate::json_compat::python_json_value(&Value::Object(metadata));
    let version = item.version + 1;
    transaction.execute(
        format!(
            "UPDATE loop_items SET metadata={}, version={version}, updated_at=now() WHERE loop_items.id = {}",
            mysql_literal(&serialized),
            mysql_literal(item_id),
        ),
        (),
    ).await?;
    Ok(())
}

struct NewMessage<'a> {
    scope: &'a CommentScope<'a>,
    message_id: &'a str,
    client_id: &'a str,
    user_id: i32,
    user_name: &'a str,
    body: &'a str,
    reply: &'a ReplyContext,
    metadata: Value,
}

impl NewMessage<'_> {
    fn insert_statement(&self) -> String {
        let runtime_activity_key = sha256_hex(format!("message\0{}", self.message_id).as_bytes());
        let metadata = crate::json_compat::python_json_value(&self.metadata);
        format!(
            "INSERT INTO project_chat_messages (message_id, client_message_id, project_id, task_id, \
             sender_type, sender_id, sender_name, message_type, content, metadata, trigger_message_id, \
             reply_to_message_id, thread_root_message_id, agent_id, runtime_device_id, runtime_task_id, \
             runtime_activity_key, status, deleted_at) VALUES ({}, {}, {}, {}, 'user', '{}', {}, 'text', \
             {}, {}, '', {}, {}, '', '', '', {}, 'completed', '1970-01-01 00:00:00')",
            mysql_literal(self.message_id),
            mysql_literal(self.client_id),
            mysql_literal(self.scope.project_id),
            mysql_literal(self.scope.item_id),
            self.user_id,
            mysql_literal(self.user_name),
            mysql_literal(self.body),
            mysql_literal(&metadata),
            mysql_literal(&self.reply.message_id),
            mysql_literal(&self.reply.root_id),
            mysql_literal(&runtime_activity_key),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn existing_automation_message(publication: &Value) -> MessageRow {
        let now = chrono::NaiveDate::from_ymd_opt(2026, 12, 9)
            .unwrap()
            .and_hms_opt(8, 0, 0)
            .unwrap();
        MessageRow {
            id: 1,
            message_id: "message".into(),
            client_message_id: "client".into(),
            project_id: "42".into(),
            task_id: "PROJ-1".into(),
            sender_type: "user".into(),
            sender_id: "12".into(),
            sender_name: "Automation owner".into(),
            message_type: "text".into(),
            content: "published".into(),
            metadata: Some(brz_mysql::Json(
                json!({"automation_publication": publication}),
            )),
            trigger_message_id: String::new(),
            reply_to_message_id: String::new(),
            thread_root_message_id: String::new(),
            agent_id: String::new(),
            runtime_device_id: String::new(),
            runtime_task_id: String::new(),
            status: "completed".into(),
            created_at: now,
            updated_at: now,
        }
    }

    #[tokio::test]
    async fn reply_to_stand_in_uses_same_thread_and_owner_without_runtime_metadata() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::Text};
        let fixture = MysqlRows::start(|sql| {
            if sql.contains("sender_type = 'agent'") {
                vec![
                    ("project_chat_messages_sender_name", Text("Writer".into())),
                    (
                        "project_chat_messages_metadata",
                        Text(
                            json!({"stand_in":{"user_id":7,"role_id":"author","private":"hidden"}})
                                .to_string(),
                        ),
                    ),
                ]
            } else {
                vec![
                    ("project_chat_messages_task_id", Text("A-1".into())),
                    (
                        "project_chat_messages_thread_root_message_id",
                        Text("root".into()),
                    ),
                    (
                        "project_chat_messages_content",
                        Text("prior\n comment".into()),
                    ),
                ]
            }
        })
        .await;
        let (reply, recipient) = fixture
            .mysql
            .with_transaction(async |tx| {
                let reply = reply_context_on(tx, "42", "A-1", Some("child"))
                    .await?
                    .unwrap();
                let recipient = stand_in_recipient_on(tx, &reply.message_id).await?;
                Ok((reply, recipient))
            })
            .await
            .unwrap();
        assert_eq!(reply.root_id, "root");
        assert_eq!(reply.preview.as_deref(), Some("prior comment"));
        assert_eq!(
            recipient,
            Some(json!({"user_id":7,"role_id":"author","name":"Writer"}))
        );
    }

    #[test]
    fn human_retries_return_original_message_and_preserve_reply_metadata() {
        let scope = CommentScope {
            project_id: "42",
            project_number: 42,
            item_id: "PROJ-1",
        };
        let mut existing = existing_automation_message(&Value::Null);
        existing.metadata = Some(brz_mysql::Json(
            json!({"mentions":[{"type":"user","id":"9","label":"Alex"}],
            "stand_in_reply_to":{"user_id":9,"name":"Alex","role_id":"writer"}}),
        ));
        let view = existing_view(
            existing,
            &scope,
            &json!({"mentions":[]}),
            "edited",
            "Author",
        )
        .unwrap();
        assert_eq!(view["generationSource"], "human");
        assert_eq!(view["content"], "published");
        assert_eq!(view["metadata"]["stand_in_reply_to"]["user_id"], 9);
    }

    #[test]
    fn automation_retries_require_the_same_issue_device_and_content() {
        let scope = CommentScope {
            project_id: "42",
            project_number: 42,
            item_id: "PROJ-1",
        };
        let source = AutomationPublicationSource {
            device_id: "device".into(),
            task_id: "task".into(),
        };
        let publication = json!({"automation_publication": source.publication(12, 34)});
        let existing = existing_automation_message(&publication["automation_publication"]);
        let view =
            existing_view(existing.clone(), &scope, &publication, "published", "Owner").unwrap();
        assert_eq!(view["messageId"], "message");
        assert_eq!(view["actorUserId"], "12");
        assert_eq!(view["actorDisplayName"], "Owner");
        assert_eq!(view["generationSource"], "ai");
        assert!(
            existing_view(
                existing.clone(),
                &scope,
                &publication,
                "different content",
                "Owner"
            )
            .is_err()
        );
        assert!(
            existing_view(
                existing.clone(),
                &scope,
                &json!({"automation_publication":source.publication(12, 99)}),
                "published",
                "Owner"
            )
            .is_err()
        );
        let different_issue = CommentScope {
            item_id: "PROJ-2",
            ..scope
        };
        assert!(
            existing_view(
                existing,
                &different_issue,
                &publication,
                "published",
                "Owner"
            )
            .is_err()
        );
    }

    #[test]
    fn protected_issue_visibility_honors_item_and_project_settings() {
        assert!(issue_is_related_only(None, Some("related")));
        assert!(issue_is_related_only(Some("related"), Some("open")));
        assert!(!issue_is_related_only(Some("open"), Some("related")));
        assert!(!issue_is_related_only(Some("unknown"), None));
    }

    #[test]
    fn automation_source_validation_rejects_forged_ownership_and_invalid_identifiers() {
        assert!(
            serde_json::from_value::<AutomationPublicationSource>(json!({
                "device_id": "device", "task_id": "task", "owner_user_id": 1,
            }))
            .is_err()
        );
        for device_id in [" ", "a\u{7f}", "abc\n"] {
            assert!(
                AutomationPublicationSource {
                    device_id: device_id.to_owned(),
                    task_id: "task".into(),
                }
                .validate()
                .is_err()
            );
        }
        let source = AutomationPublicationSource {
            device_id: "device".into(),
            task_id: "task".into(),
        };
        source.validate().unwrap();
        assert_eq!(
            source.publication(12, 34),
            json!({
                "device_owned": true, "owner_user_id": 12, "device_record_id": 34,
                "device_id": "device", "task_id": "task",
            })
        );
    }
}
