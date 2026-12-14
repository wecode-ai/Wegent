// SPDX-License-Identifier: Apache-2.0

//! SQL and row helpers for the Issue activity-comment publication.
//!
//! Every statement is rendered the way the source's PyMySQL session records
//! it: inlined literals and SQLAlchemy labels, because Replay matches the
//! statement shape and the positional arguments of the recorded exchanges.
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::mysql_query::MysqlQuery;
use wegent_project_coordination::cloud_projects::members::{self, ProjectEntityRow};
use wegent_project_coordination::cloud_projects::{
    ProjectAccessRow, ProjectListRow, project_access_point_statement,
};
use wegent_project_coordination::loop_tasks::human_task_binding::direct_human_assignment_id;
use wegent_project_coordination::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;
use wegent_project_coordination::loop_tasks::loop_repository::{
    AssignmentMetadata, BindingRow, CommentRow, assignment_comments_query,
};
use wegent_project_coordination::project_chat_message::MessageRow;

/// The single approved-workspace projection of one access-point read.
pub(super) struct AccessPoint {
    pub(super) project: ProjectListRow,
    pub(super) priority: i64,
    pub(super) workspace_id: Option<i64>,
}

/// `project_access_query(...).first()` on the caller's transaction: the
/// recorded `_require_scope` access point.
pub(super) async fn access_point_on<Q: MysqlQuery>(
    query: &mut Q,
    project_id: i64,
    user_id: i32,
) -> brz_mysql::MysqlResult<Option<AccessPoint>> {
    let row: Option<brz_mysql::MysqlRow> = query
        .fetch_optional(project_access_point_statement(user_id, project_id), ())
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let priority: i64 = row.get_required("anon_3_priority")?;
    let workspace_id: Option<i64> = row.get("anon_1")?;
    let project = ProjectListRow::from_mysql_row(row)?;
    Ok(Some(AccessPoint {
        project,
        priority,
        workspace_id,
    }))
}

/// `collaboration_permission_service.project_sources`: the parent workspace
/// Kind and the approved grants, on the caller's transaction.
pub(super) async fn record_sources_on<Q: MysqlQuery>(
    query: &mut Q,
    project_id: i64,
    user_id: i32,
    workspace_id: Option<i64>,
) -> brz_mysql::MysqlResult<()> {
    if let Some(workspace) = members::workspace_kind_on(&mut *query, workspace_id).await?
        && workspace.kind == "CollaborationWorkspace"
        && workspace.is_active
        && workspace.user_id != user_id
    {
        members::approved_membership_on(&mut *query, "Workspace", workspace.id, user_id).await?;
    }
    members::approved_membership_on(&mut *query, "CloudProject", project_id, user_id).await?;
    Ok(())
}

/// `require_cloud_project_role`'s complete read (access point and sources) on
/// the caller's transaction.
pub(crate) async fn project_access_details_on<Q: MysqlQuery>(
    query: &mut Q,
    project_id: i64,
    user_id: i32,
) -> brz_mysql::MysqlResult<Option<ProjectAccessRow>> {
    let Some(point) = access_point_on(&mut *query, project_id, user_id).await? else {
        return Ok(None);
    };
    record_sources_on(&mut *query, project_id, user_id, point.workspace_id).await?;
    Ok(Some(ProjectAccessRow {
        project: point.project,
        priority: point.priority,
    }))
}

/// One row from the bare `SELECT project_chat_messages.<column>` refresh.
#[derive(Clone, Debug, FromMysqlRow)]
pub(super) struct BareMessageRow {
    pub(super) id: i64,
    message_id: String,
    client_message_id: String,
    project_id: String,
    task_id: String,
    sender_type: String,
    sender_id: String,
    sender_name: String,
    message_type: String,
    content: String,
    pub(super) metadata: Option<Json<Value>>,
    trigger_message_id: String,
    reply_to_message_id: String,
    thread_root_message_id: String,
    agent_id: String,
    runtime_device_id: String,
    runtime_task_id: String,
    status: String,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
}

impl BareMessageRow {
    pub(super) fn into_message_row(self) -> MessageRow {
        MessageRow {
            id: self.id,
            message_id: self.message_id,
            client_message_id: self.client_message_id,
            project_id: self.project_id,
            task_id: self.task_id,
            sender_type: self.sender_type,
            sender_id: self.sender_id,
            sender_name: self.sender_name,
            message_type: self.message_type,
            content: self.content,
            metadata: self.metadata,
            trigger_message_id: self.trigger_message_id,
            reply_to_message_id: self.reply_to_message_id,
            thread_root_message_id: self.thread_root_message_id,
            agent_id: self.agent_id,
            runtime_device_id: self.runtime_device_id,
            runtime_task_id: self.runtime_task_id,
            status: self.status,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }

    pub(super) fn sender_type(&self) -> &str {
        &self.sender_type
    }

    pub(super) fn sender_id(&self) -> &str {
        &self.sender_id
    }

    pub(super) fn raw_metadata(&self) -> Value {
        self.metadata
            .as_ref()
            .map(|json| json.0.clone())
            .unwrap_or_else(|| json!({}))
    }
}

/// `db.refresh(row)`: the unlabeled column refresh, on the publication
/// session's transaction.
pub(super) async fn reload_message_on<Q: MysqlQuery>(
    query: &mut Q,
    id: i64,
) -> brz_mysql::MysqlResult<Option<BareMessageRow>> {
    let sql = format!(
        "SELECT project_chat_messages.id, project_chat_messages.message_id, \
         project_chat_messages.client_message_id, project_chat_messages.project_id, \
         project_chat_messages.task_id, project_chat_messages.sender_type, \
         project_chat_messages.sender_id, project_chat_messages.sender_name, \
         project_chat_messages.message_type, project_chat_messages.content, \
         project_chat_messages.metadata, project_chat_messages.trigger_message_id, \
         project_chat_messages.reply_to_message_id, project_chat_messages.thread_root_message_id, \
         project_chat_messages.agent_id, project_chat_messages.runtime_device_id, \
         project_chat_messages.runtime_task_id, project_chat_messages.runtime_activity_key, \
         project_chat_messages.status, project_chat_messages.created_at, \
         project_chat_messages.updated_at, project_chat_messages.deleted_at \n\
         FROM project_chat_messages \n\
         WHERE project_chat_messages.id = {id}"
    );
    query.fetch_optional(sql, ()).await
}

/// `message_provenance.message_actor_id`'s actor reload on the publication
/// session's transaction: the labeled `db.get(User, id)` read with the id
/// inlined.
pub(super) async fn user_name_on<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
) -> brz_mysql::MysqlResult<Option<String>> {
    let sql = wegent_identity::user_reader::USER_BY_ID_REFRESH_QUERY.replacen(
        '?',
        &user_id.to_string(),
        1,
    );
    let user: Option<brz_mysql::MysqlRow> = query.fetch_optional(sql, ()).await?;
    match user {
        Some(user) => Ok(Some(user.get_required("users_user_name")?)),
        None => Ok(None),
    }
}

/// The scoped `loop_items` task row with the raw metadata document.
#[derive(Debug, FromMysqlRow)]
pub(super) struct TaskNodeRow {
    #[mysql(rename = "loop_items_id")]
    #[allow(dead_code, reason = "selected to mirror the source entity projection")]
    id: String,
    #[mysql(rename = "loop_items_cloud_project_id")]
    #[allow(dead_code, reason = "selected to mirror the source entity projection")]
    cloud_project_id: String,
    #[mysql(rename = "loop_items_assignee_user_id")]
    pub(super) assignee_user_id: Option<i32>,
    #[mysql(rename = "loop_items_status")]
    pub(super) status: Option<String>,
    #[mysql(rename = "loop_items_version")]
    pub(super) version: i64,
    #[mysql(rename = "loop_items_metadata")]
    pub(super) metadata: Option<Json<Value>>,
}

/// `_require_scope`'s task lookup, `with_for_update()`.
pub(super) async fn lock_scope_task<T: MysqlTransaction>(
    transaction: &mut T,
    item_id: &str,
    project_id: &str,
) -> brz_mysql::MysqlResult<Option<TaskNodeRow>> {
    let sql = format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.cloud_project_id = {} \
         AND loop_items.resource_type = 'task' \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('task') \n LIMIT 1 FOR UPDATE",
        mysql_literal(item_id),
        mysql_literal(project_id)
    );
    transaction.fetch_optional(sql, ()).await
}

/// `db.query(LoopItem).filter_by(id=item_id).populate_existing().with_for_update().one()`.
pub(super) async fn lock_task_item<T: MysqlTransaction>(
    transaction: &mut T,
    item_id: &str,
) -> brz_mysql::MysqlResult<Option<TaskNodeRow>> {
    let sql = format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.resource_type IN ('task') FOR UPDATE",
        mysql_literal(item_id)
    );
    transaction.fetch_optional(sql, ()).await
}

/// `active_task_binding_query(..., lock=True).all()` for the exact Issue scope.
pub(super) async fn active_task_bindings<T: MysqlTransaction>(
    transaction: &mut T,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    task_id: &str,
    device_ids: &[String],
) -> brz_mysql::MysqlResult<Vec<BindingRow>> {
    let devices = device_ids
        .iter()
        .map(|device| mysql_literal(device))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.task_id = {} \
         AND (loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.cloud_project_id = {} AND loop_items.loop_item_id = {} \
         AND loop_items.task_user_id = {user_id} AND loop_items.device_id IN ({devices}) \
         AND loop_items.resource_type IN ('execution') \
         ORDER BY loop_items.linked_at DESC, loop_items.id DESC FOR UPDATE",
        mysql_literal(task_id),
        mysql_literal(project_id),
        mysql_literal(item_id)
    );
    transaction.fetch_all(sql, ()).await
}

/// The dedup probe outcome for one public reply identity.
pub(super) enum ExistingReply {
    None,
    Same(i64),
    Conflict,
}

/// `existing_public_reply(...)`: the dedup probe and its content conflict.
pub(super) async fn existing_public_reply<T: MysqlTransaction>(
    transaction: &mut T,
    sender: &str,
    client: &str,
    body: &str,
) -> brz_mysql::MysqlResult<ExistingReply> {
    #[derive(FromMysqlRow)]
    struct ExistingRow {
        #[mysql(rename = "project_chat_messages_id")]
        id: i64,
        #[mysql(rename = "project_chat_messages_content")]
        content: String,
    }
    let sql = format!(
        "SELECT {DEDUP_COLUMNS} \nFROM project_chat_messages \n\
         WHERE project_chat_messages.sender_type = 'agent' \
         AND project_chat_messages.sender_id = {} \
         AND project_chat_messages.client_message_id = {} \n LIMIT 1",
        mysql_literal(sender),
        mysql_literal(client)
    );
    let row: Option<ExistingRow> = transaction.fetch_optional(sql, ()).await?;
    Ok(match row {
        None => ExistingReply::None,
        Some(row) if row.content == body => ExistingReply::Same(row.id),
        Some(_) => ExistingReply::Conflict,
    })
}

/// The labeled `project_chat_messages` entity projection including
/// `runtime_activity_key` and `deleted_at`.
pub(super) const DEDUP_COLUMNS: &str = "project_chat_messages.id AS project_chat_messages_id, \
     project_chat_messages.message_id AS project_chat_messages_message_id, \
     project_chat_messages.client_message_id AS project_chat_messages_client_message_id, \
     project_chat_messages.project_id AS project_chat_messages_project_id, \
     project_chat_messages.task_id AS project_chat_messages_task_id, \
     project_chat_messages.sender_type AS project_chat_messages_sender_type, \
     project_chat_messages.sender_id AS project_chat_messages_sender_id, \
     project_chat_messages.sender_name AS project_chat_messages_sender_name, \
     project_chat_messages.message_type AS project_chat_messages_message_type, \
     project_chat_messages.content AS project_chat_messages_content, \
     project_chat_messages.metadata AS project_chat_messages_metadata, \
     project_chat_messages.trigger_message_id AS project_chat_messages_trigger_message_id, \
     project_chat_messages.reply_to_message_id AS project_chat_messages_reply_to_message_id, \
     project_chat_messages.thread_root_message_id AS project_chat_messages_thread_root_message_id, \
     project_chat_messages.agent_id AS project_chat_messages_agent_id, \
     project_chat_messages.runtime_device_id AS project_chat_messages_runtime_device_id, \
     project_chat_messages.runtime_task_id AS project_chat_messages_runtime_task_id, \
     project_chat_messages.runtime_activity_key AS project_chat_messages_runtime_activity_key, \
     project_chat_messages.status AS project_chat_messages_status, \
     project_chat_messages.created_at AS project_chat_messages_created_at, \
     project_chat_messages.updated_at AS project_chat_messages_updated_at, \
     project_chat_messages.deleted_at AS project_chat_messages_deleted_at";

/// `public_reply_key`: sha256 of the NUL-joined reply identity.
pub(super) fn public_reply_key(
    project_id: &str,
    item_id: &str,
    device_id: &str,
    task_id: &str,
    message_id: &str,
) -> String {
    sha256_hex(
        [project_id, item_id, device_id, task_id, message_id]
            .join("\0")
            .as_bytes(),
    )
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// `_dispatch_endpoint_belongs_to`.
pub(super) fn dispatch_endpoint_belongs_to(
    metadata: &Map<String, Value>,
    user_id: i32,
    role_id: &str,
) -> bool {
    let Some(endpoint) = metadata
        .get("assistant_endpoint_ref")
        .and_then(Value::as_str)
    else {
        return false;
    };
    let parts: Vec<&str> = endpoint.split(':').collect();
    if parts.len() < 3 || parts.last() != Some(&role_id) {
        return false;
    }
    if let Some(owner) = metadata.get("assistant_owner_user_id")
        && owner.as_i64() != Some(i64::from(user_id))
    {
        return false;
    }
    parts
        .get(1)
        .and_then(|part| part.parse::<i64>().ok())
        .is_some_and(|owner| owner == i64::from(user_id))
}

/// `advance_content_revision(metadata)` without a read-cursor update.
pub(super) fn advance_content_revision(metadata: &mut Map<String, Value>) {
    let revision = metadata
        .get("content_revision")
        .and_then(Value::as_i64)
        .filter(|value| *value >= 1)
        .unwrap_or(1)
        + 1;
    metadata.insert("content_revision".into(), json!(revision));
}

/// `_preserve_issue_runner_binding` (`LoopItem.before_update`).
pub(super) async fn protect_runner_binding<T: MysqlTransaction>(
    transaction: &mut T,
    item_id: &str,
    metadata: &mut Map<String, Value>,
) -> brz_mysql::MysqlResult<()> {
    #[derive(FromMysqlRow)]
    struct PersistedRow {
        metadata: Option<Json<Value>>,
    }
    let sql = format!(
        "SELECT loop_items.metadata \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.resource_type IN ('task') FOR UPDATE",
        mysql_literal(item_id)
    );
    let persisted: Option<PersistedRow> = transaction.fetch_optional(sql, ()).await?;
    if let Some(Json(Value::Object(persisted))) = persisted.and_then(|row| row.metadata) {
        for key in ["runner_binding", "runner_binding_conflict"] {
            if let Some(value) = persisted.get(key) {
                metadata.insert(key.to_owned(), value.clone());
            }
        }
    }
    Ok(())
}

/// `item.metadata_json = ...; item.version += 1`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn update_item<T: MysqlTransaction>(
    transaction: &mut T,
    item: &TaskNodeRow,
    item_id: &str,
    metadata: &Map<String, Value>,
    status_changed: bool,
    status: Option<&str>,
    completed_at: Option<NaiveDateTime>,
) -> brz_mysql::MysqlResult<()> {
    let metadata = crate::json_compat::python_json_value(&Value::Object(metadata.clone()));
    let version = item.version + 1;
    let mut sql = format!(
        "UPDATE loop_items SET metadata={}, version={version}, updated_at=now()",
        mysql_literal(&metadata)
    );
    if status_changed {
        if let Some(status) = status {
            sql.push_str(&format!(", status={}", mysql_literal(status)));
        }
        if let Some(completed_at) = completed_at {
            sql.push_str(&format!(
                ", completed_at={}",
                mysql_literal(&completed_at.format("%Y-%m-%d %H:%M:%S%.6f").to_string())
            ));
        }
    }
    sql.push_str(&format!(
        " WHERE loop_items.id = {}",
        mysql_literal(item_id)
    ));
    transaction.execute(sql, ()).await?;
    Ok(())
}

/// The bespoke 19-column `project_chat_messages` INSERT with `deleted_at`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn insert_public_reply<T: MysqlTransaction>(
    transaction: &mut T,
    project_id: &str,
    item_id: &str,
    sender: &str,
    client: &str,
    body: &str,
    message_id: &str,
    sender_name: &str,
    metadata: &Value,
) -> brz_mysql::MysqlResult<i64> {
    let runtime_activity_key = format!("message\0{message_id}");
    let runtime_activity_key = sha256_hex(runtime_activity_key.as_bytes());
    let metadata = crate::json_compat::python_json_value(metadata);
    let sql = format!(
        "INSERT INTO project_chat_messages (message_id, client_message_id, project_id, task_id, \
         sender_type, sender_id, sender_name, message_type, content, metadata, trigger_message_id, \
         reply_to_message_id, thread_root_message_id, agent_id, runtime_device_id, runtime_task_id, \
         runtime_activity_key, status, deleted_at) VALUES ({}, {}, {}, {}, 'agent', {}, {}, 'text', \
         {}, {}, '', '', {}, '', '', '', {}, 'completed', '1970-01-01 00:00:00')",
        mysql_literal(message_id),
        mysql_literal(client),
        mysql_literal(project_id),
        mysql_literal(item_id),
        mysql_literal(sender),
        mysql_literal(sender_name),
        mysql_literal(body),
        mysql_literal(&metadata),
        mysql_literal(message_id),
        mysql_literal(&runtime_activity_key),
    );
    transaction
        .execute(sql, ())
        .await
        .map(|execution| execution.last_insert_id as i64)
}

/// `human_task_bindings(db, [item], user_id, projects=[project])` for one item.
pub(super) async fn human_task_bindings<T: MysqlTransaction>(
    transaction: &mut T,
    item: &TaskNodeRow,
    user_id: i32,
    project: &ProjectEntityRow,
    item_id: &str,
) -> brz_mysql::MysqlResult<Option<Value>> {
    let metadata = item
        .metadata
        .as_ref()
        .map(|json| &json.0)
        .cloned()
        .unwrap_or_else(|| json!({}));
    let eligible = item.assignee_user_id == Some(user_id)
        && task_provider(project) == "local"
        && ["workflow", "external_index", "external_shadow"]
            .iter()
            .all(|key| !python_truthy(&metadata[*key]));
    if !eligible {
        return Ok(None);
    }
    let comments: Vec<CommentRow> = transaction
        .fetch_all(
            assignment_comments_query(std::slice::from_ref(&item_id.to_owned())),
            (),
        )
        .await?;
    let cancelled: std::collections::HashSet<&str> = comments
        .iter()
        .filter_map(|comment| comment.assignment())
        .filter(|metadata| {
            metadata.event_type.as_deref() == Some("assignment")
                && metadata.action.as_deref() == Some("unassign")
        })
        .filter_map(|metadata| metadata.assignment_event_id.as_deref())
        .collect();
    let active: Vec<(&CommentRow, &AssignmentMetadata)> = comments
        .iter()
        .filter_map(|comment| {
            let metadata = comment.assignment()?;
            (metadata.event_type.as_deref() == Some("assignment")
                && metadata.action.as_deref() == Some("assign")
                && !cancelled.contains(comment.id.as_str()))
            .then_some((comment, metadata))
        })
        .collect();
    if active.len() != 1 {
        return Ok(None);
    }
    let (comment, assignment) = active[0];
    let member_type = match assignment.target_type.as_deref() {
        Some("user") | Some("human") => "human",
        Some("agent") | Some("team") => "agent",
        _ => return Ok(None),
    };
    if member_type != "human"
        || assignment.trigger.as_deref() == Some("default")
        || assignment
            .workflow_step
            .as_deref()
            .is_some_and(|step| !step.is_empty())
        || assignment.target_id.as_deref() != Some(user_id.to_string().as_str())
    {
        return Ok(None);
    }
    if assignment.trigger.as_deref() == Some("collaboration_round") {
        // The manager-round projection reads recorded activity messages; the
        // recorded stand-in cases use the direct assignment below.
        return Ok(None);
    }
    Ok(Some(json!({
        "humanAssignmentId": direct_human_assignment_id(item_id, &comment.id),
        "dispatchId": format!("direct-human:{}", comment.id),
        "dispatchRoundId": "direct",
        "assignmentId": &comment.id,
    })))
}

fn python_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(values) => !values.is_empty(),
        Value::Object(values) => !values.is_empty(),
    }
}

fn task_provider(project: &ProjectEntityRow) -> String {
    const KNOWN: [&str; 4] = ["local", "github", "gitlab", "dingtalk_aitable"];
    project
        .metadata
        .as_ref()
        .and_then(|json| json.0.value.as_ref())
        .and_then(|metadata| metadata.task_provider.as_deref())
        .filter(|provider| KNOWN.contains(provider))
        .unwrap_or("local")
        .to_string()
}

/// `automatic_project_status`.
pub(super) fn automatic_project_status(
    project: &ProjectEntityRow,
    current_status: &str,
    candidate_status: &str,
) -> String {
    if current_status == "completed" {
        return current_status.to_string();
    }
    if !board_statuses(project)
        .iter()
        .any(|(id, _)| id == candidate_status)
    {
        return current_status.to_string();
    }
    candidate_status.to_string()
}

fn board_statuses(project: &ProjectEntityRow) -> Vec<(String, String)> {
    if let Some(raw) = project
        .metadata
        .as_ref()
        .and_then(|json| json.0.value.as_ref())
        .and_then(|metadata| metadata.board_config.as_ref())
        .map(brz_json::OpaqueJson::to_value)
        && let Some(statuses) = raw.get("statuses").and_then(Value::as_array)
    {
        return statuses
            .iter()
            .filter_map(|entry| {
                let id = entry.get("id")?.as_str()?;
                Some((
                    id.to_owned(),
                    entry
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                ))
            })
            .collect();
    }
    [
        ("inbox", "收集箱"),
        ("pending", "待开始"),
        ("in_progress", "进行中"),
        ("in_review", "待确认"),
        ("completed", "已完成"),
    ]
    .iter()
    .map(|(id, name)| ((*id).to_owned(), (*name).to_owned()))
    .collect()
}

fn status_name(project: &ProjectEntityRow, status: &str) -> String {
    board_statuses(project)
        .into_iter()
        .find(|(id, _)| id == status)
        .map(|(_, name)| name)
        .unwrap_or_default()
}

/// `write_status_change`.
#[allow(clippy::too_many_arguments)]
pub(super) fn write_status_change(
    metadata: &mut Map<String, Value>,
    project: &ProjectEntityRow,
    from_status: &str,
    to_status: &str,
    trigger: &str,
    by_user_id: Option<i32>,
    completion_owner_user_id: Option<i32>,
) {
    let mut history = metadata
        .get("status_history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let owner = completion_owner_user_id.filter(|owner| *owner > 0);
    if to_status == "completed" {
        metadata.insert(
            "completion_owner_user_id".into(),
            owner.map_or(Value::Null, |owner| json!(owner)),
        );
    } else {
        metadata.remove("completion_owner_user_id");
    }
    let mut event = Map::new();
    event.insert("from_status".into(), json!(from_status));
    event.insert(
        "from_status_name".into(),
        json!(status_name(project, from_status)),
    );
    event.insert("to_status".into(), json!(to_status));
    event.insert(
        "to_status_name".into(),
        json!(status_name(project, to_status)),
    );
    event.insert("trigger".into(), json!(trigger));
    event.insert(
        "by_user_id".into(),
        by_user_id.map_or(Value::Null, |user| json!(user)),
    );
    event.insert("at".into(), json!(chrono::Utc::now().to_rfc3339()));
    history.push(Value::Object(event));
    metadata.insert("status_history".into(), Value::Array(history));
}

/// The `assistant_publication` Issue metadata fields of an auto-published
/// stand-in reply.
pub(super) fn message_metadata_publication(metadata: &mut Map<String, Value>, message_id: &str) {
    metadata.insert("awaiting_public_summary".into(), Value::Bool(false));
    metadata.insert("assistant_publication_message_id".into(), json!(message_id));
    metadata.insert("assistant_result_message_id".into(), json!(message_id));
}

/// The post-commit `publish_loop_item_changed` recipients.
pub(crate) struct ChangeRecipients {
    pub(crate) project_id: String,
    pub(crate) version: i64,
    pub(crate) users: Vec<i64>,
}

/// CPython's `PERTURB_SHIFT` for set probing.
const PERTURB_SHIFT: u32 = 5;

/// One CPython set table slot.
#[derive(Clone, Copy)]
enum SetSlot {
    Empty,
    Entry(i64),
}

/// `for user_id in recipient_ids`: CPython's set iteration order over the
/// source's insertion sequence. The publication emits one
/// `wework:loop_item:changed` per recipient in this order, so the order is
/// observable on the wire.
fn python_set_iteration(insertions: &[i64]) -> Vec<i64> {
    let mut table = vec![SetSlot::Empty; 8];
    let mut used = 0usize;
    let mut fill = 0usize;
    for &value in insertions {
        set_add(&mut table, &mut used, &mut fill, value);
    }
    table
        .into_iter()
        .filter_map(|slot| match slot {
            SetSlot::Entry(value) => Some(value),
            SetSlot::Empty => None,
        })
        .collect()
}

/// `set_add_entry`: hash is the integer itself, open addressing with the
/// CPython perturb probe, and the `used * 4` resize after the table passes
/// two-thirds full.
fn set_add(table: &mut Vec<SetSlot>, used: &mut usize, fill: &mut usize, value: i64) {
    let hash = value as u64;
    let mask = table.len() - 1;
    let mut perturb = hash;
    let mut index = (hash & mask as u64) as usize;
    loop {
        match table[index] {
            SetSlot::Entry(existing) if existing == value => return,
            SetSlot::Empty => {
                table[index] = SetSlot::Entry(value);
                *fill += 1;
                *used += 1;
                if *fill * 3 >= (mask + 1) * 2 {
                    set_resize(table, *used);
                    *fill = *used;
                }
                return;
            }
            SetSlot::Entry(_) => {}
        }
        perturb >>= PERTURB_SHIFT;
        index = ((index as u64 * 5 + 1 + perturb) as usize) & mask;
    }
}

/// `set_table_resize`: the smallest power of two strictly larger than
/// `used * 4` (or `used * 2` above 50000), reinserting entries in old-table
/// order.
fn set_resize(table: &mut Vec<SetSlot>, used: usize) {
    let minused = if used > 50000 { used * 2 } else { used * 4 };
    let mut newsize = 8;
    while newsize <= minused {
        newsize <<= 1;
    }
    let mut resized = vec![SetSlot::Empty; newsize];
    for slot in table.iter() {
        if let SetSlot::Entry(value) = slot {
            set_insert_clean(&mut resized, *value);
        }
    }
    *table = resized;
}

fn set_insert_clean(table: &mut [SetSlot], value: i64) {
    let hash = value as u64;
    let mask = table.len() - 1;
    let mut perturb = hash;
    let mut index = (hash & mask as u64) as usize;
    while matches!(table[index], SetSlot::Entry(_)) {
        perturb >>= PERTURB_SHIFT;
        index = ((index as u64 * 5 + 1 + perturb) as usize) & mask;
    }
    table[index] = SetSlot::Entry(value);
}

/// `_commit`'s post-commit `publish_loop_item_changed`: the expired Issue row
/// is re-read as the full labeled entity, then collaborators and project
/// members complete the recipient set. All three reads run on the publication
/// session's transaction, matching the recorded single connection.
pub(super) async fn change_recipients_on<Q: MysqlQuery>(
    query: &mut Q,
    item_id: &str,
    actor_user_id: i64,
) -> brz_mysql::MysqlResult<Option<ChangeRecipients>> {
    #[derive(FromMysqlRow)]
    struct ChangeRow {
        #[mysql(rename = "loop_items_cloud_project_id")]
        cloud_project_id: Option<String>,
        #[mysql(rename = "loop_items_version")]
        version: Option<i64>,
        #[mysql(rename = "loop_items_created_by_user_id")]
        created_by_user_id: Option<i64>,
    }
    let item: Option<ChangeRow> = query
        .fetch_optional(
            format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
                 WHERE loop_items.id = {} AND loop_items.resource_type IN ('task')",
                mysql_literal(item_id)
            ),
            (),
        )
        .await?;
    let Some(item) = item else {
        return Ok(None);
    };
    change_recipients_for_item_on(
        query,
        item_id,
        item.cloud_project_id.unwrap_or_default(),
        item.version.unwrap_or(0),
        item.created_by_user_id.unwrap_or(0),
        actor_user_id,
    )
    .await
    .map(Some)
}

pub(crate) async fn change_recipients_for_item_on<Q: MysqlQuery>(
    query: &mut Q,
    item_id: &str,
    project_id: String,
    version: i64,
    creator_user_id: i64,
    actor_user_id: i64,
) -> brz_mysql::MysqlResult<ChangeRecipients> {
    #[derive(FromMysqlRow)]
    struct CollaboratorRow {
        #[mysql(rename = "loop_items_user_id")]
        id: Option<i64>,
    }
    #[derive(FromMysqlRow)]
    struct MemberRow {
        #[mysql(rename = "resource_members_user_id")]
        id: Option<i64>,
    }
    let collaborators: Vec<CollaboratorRow> = query
        .fetch_all(
            format!(
                "SELECT loop_items.user_id AS loop_items_user_id \nFROM loop_items \n\
                 WHERE loop_items.loop_item_id = {} \
                 AND loop_items.resource_type IN ('collaborator')",
                mysql_literal(item_id)
            ),
            (),
        )
        .await?;
    let members: Vec<MemberRow> = query
        .fetch_all(
            format!(
                "SELECT resource_members.user_id AS resource_members_user_id \n\
                 FROM resource_members \n\
                 WHERE resource_members.resource_type IN ('CloudProject', 'CLOUD_PROJECT') \
                 AND resource_members.resource_id = {} \
                 AND resource_members.entity_type = 'user' \
                 AND resource_members.status IN ('approved', 'APPROVED')",
                mysql_literal(&project_id)
            ),
            (),
        )
        .await?;
    // `recipient_ids = {actor_user_id, int(item.created_by_user_id or 0)}`,
    // then `.update(...)` for the truthy collaborator and member ids, then
    // `.discard(0)`. The emit order is the CPython set iteration order.
    let mut insertions = vec![actor_user_id, creator_user_id];
    insertions.extend(
        collaborators
            .iter()
            .filter_map(|row| row.id)
            .filter(|user_id| *user_id != 0),
    );
    insertions.extend(
        members
            .iter()
            .filter_map(|row| row.id)
            .filter(|user_id| *user_id != 0),
    );
    let users = python_set_iteration(&insertions)
        .into_iter()
        .filter(|user_id| *user_id != 0)
        .collect();
    Ok(ChangeRecipients {
        project_id,
        version,
        users,
    })
}

/// PyMySQL's `escape_string` table, applied to one SQL string literal.
pub(super) fn mysql_literal(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for character in value.chars() {
        match character {
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '"' => out.push_str("\\\""),
            '\u{1a}' => out.push_str("\\Z"),
            other => out.push(other),
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests;
