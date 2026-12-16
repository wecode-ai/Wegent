// SPDX-License-Identifier: Apache-2.0

//! Read the Issue-scoped comment history and its public-reply suppression markers.

use std::collections::HashSet;
use wegent_python_compat::py_str_set_order::PyStrSetOrder;

use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow};
use serde_json::{Value, json};
use wegent_backend_persistence::mysql_query::MysqlQuery;
use wegent_project_coordination::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;
use wegent_project_coordination::project_chat_message::MessageRow;

use super::repository::{DEDUP_COLUMNS, mysql_literal};

pub(super) enum CommentPage<'a> {
    ByMessage(&'a str),
    Window { after_sequence: i64, limit: i64 },
}

const DELETED_AT_UNSET: &str = "(project_chat_messages.deleted_at IS NULL OR \
    project_chat_messages.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";

#[derive(FromMysqlRow)]
pub(super) struct IssueScope {
    #[mysql(rename = "loop_items_cloud_project_id")]
    pub(super) project_id: String,
    #[mysql(rename = "loop_items_metadata")]
    pub(super) metadata: Option<Json<Value>>,
}

/// The caller has already loaded this issue under its parent project and
/// authenticated the active viewer in the same request transaction.
pub(super) async fn viewer_invited(
    query: &mut impl MysqlQuery,
    project_id: &str,
    item_id: &str,
    user_id: i32,
) -> MysqlResult<bool> {
    let project: Option<MysqlRow> = query
        .fetch_optional(invitation_project(project_id), ())
        .await?;
    if project.is_none() {
        return Ok(false);
    }
    let invitation: Option<MysqlRow> = query
        .fetch_optional(invitation_issue(item_id, user_id), ())
        .await?;
    Ok(invitation.is_some())
}

fn invitation_project(project_id: &str) -> String {
    use wegent_project_coordination::cloud_projects::{LOOP_ITEMS_COLUMNS, WORKSPACE_ID_COLUMN};
    let project = mysql_literal(project_id);
    format!(
        "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} \n\
         FROM loop_items INNER JOIN (SELECT resource_members.resource_id AS project_id, \
         CAST(min(resource_members.entity_id) AS SIGNED INTEGER) AS workspace_id \n\
         FROM resource_members \nWHERE resource_members.resource_type = 'CloudProject' \
         AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved' \
         AND resource_members.resource_id = CAST({project} AS SIGNED INTEGER) GROUP BY resource_members.resource_id \n\
         HAVING count(distinct(resource_members.entity_id)) = 1) AS anon_3 ON anon_3.project_id = CAST(loop_items.id AS SIGNED INTEGER) \
         INNER JOIN kinds ON kinds.id = anon_3.workspace_id \n\
         WHERE loop_items.id = {project} AND loop_items.status = 'active' AND {LIVE_ITEM} \
         AND kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true \
         AND coalesce(CASE JSON_EXTRACT(loop_items.metadata, '$.\\\"task_provider\\\"') WHEN 'null' THEN NULL \
         ELSE JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata, '$.\\\"task_provider\\\"')) END, 'local') = 'local' \
         AND loop_items.resource_type IN ('project') \n LIMIT 1"
    )
}

const LIVE_ITEM: &str = "(loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
    ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";

fn invitation_issue(item_id: &str, user_id: i32) -> String {
    format!(
        "SELECT loop_items.id AS loop_items_id \nFROM loop_items \n\
         WHERE loop_items.id = {} AND {LIVE_ITEM} AND (loop_items.assignee_user_id = {user_id} \
         OR loop_items.id IN (SELECT loop_items.loop_item_id \nFROM loop_items \n\
         WHERE loop_items.user_id = {user_id} AND loop_items.resource_type IN ('collaborator'))) \
         AND loop_items.resource_type IN ('task') \n LIMIT 1",
        mysql_literal(item_id)
    )
}

pub(super) async fn issue_scope(
    query: &mut impl MysqlQuery,
    item_id: &str,
    project_id: Option<&str>,
) -> MysqlResult<Option<IssueScope>> {
    let project = project_id.map_or_else(String::new, |id| {
        format!(" AND loop_items.cloud_project_id = {}", mysql_literal(id))
    });
    let sql = format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {}{project} AND loop_items.resource_type = 'task' \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('task') \n LIMIT 1",
        mysql_literal(item_id)
    );
    query.fetch_optional(sql, ()).await
}

pub(super) async fn load_messages(
    query: &mut impl MysqlQuery,
    project_id: &str,
    item_id: &str,
    page: CommentPage<'_>,
) -> MysqlResult<Vec<MessageRow>> {
    let base = format!(
        "SELECT {DEDUP_COLUMNS} \nFROM project_chat_messages \n\
         WHERE project_chat_messages.project_id = {}",
        mysql_literal(project_id)
    );
    if let CommentPage::ByMessage(message_id) = page {
        let sql = format!(
            "{base} AND project_chat_messages.task_id = {} AND project_chat_messages.message_id = {} \
             AND {DELETED_AT_UNSET} \n LIMIT 1",
            mysql_literal(item_id),
            mysql_literal(message_id)
        );
        let row: Option<MysqlRow> = query.fetch_optional(sql, ()).await?;
        return row.iter().map(message_row).collect();
    }

    let CommentPage::Window {
        after_sequence,
        limit,
    } = page
    else {
        unreachable!();
    };
    let task = if item_id.is_empty() {
        "(project_chat_messages.task_id IS NULL OR project_chat_messages.task_id = '')".to_owned()
    } else {
        format!("project_chat_messages.task_id = {}", mysql_literal(item_id))
    };
    let sequence = if after_sequence == 0 {
        " ORDER BY project_chat_messages.id DESC".to_owned()
    } else {
        format!(
            " AND project_chat_messages.id > {after_sequence} ORDER BY project_chat_messages.id ASC"
        )
    };
    let sql = format!("{base} AND {DELETED_AT_UNSET} AND {task}{sequence} \n LIMIT {limit}");
    let mut rows: Vec<MysqlRow> = query.fetch_all(sql, ()).await?;
    if after_sequence == 0 {
        rows.reverse();
    }
    rows.iter().map(message_row).collect()
}

fn message_row(row: &MysqlRow) -> MysqlResult<MessageRow> {
    macro_rules! field {
        ($column:literal) => {
            row.get_required(concat!("project_chat_messages_", $column))?
        };
    }
    macro_rules! optional_text {
        ($column:literal) => {
            row.get::<String>(concat!("project_chat_messages_", $column))?
                .unwrap_or_default()
        };
    }
    Ok(MessageRow {
        id: field!("id"),
        message_id: field!("message_id"),
        client_message_id: optional_text!("client_message_id"),
        project_id: field!("project_id"),
        task_id: optional_text!("task_id"),
        sender_type: field!("sender_type"),
        sender_id: field!("sender_id"),
        sender_name: field!("sender_name"),
        message_type: field!("message_type"),
        content: field!("content"),
        metadata: row.get("project_chat_messages_metadata")?,
        trigger_message_id: optional_text!("trigger_message_id"),
        reply_to_message_id: optional_text!("reply_to_message_id"),
        thread_root_message_id: optional_text!("thread_root_message_id"),
        agent_id: optional_text!("agent_id"),
        runtime_device_id: optional_text!("runtime_device_id"),
        runtime_task_id: optional_text!("runtime_task_id"),
        status: field!("status"),
        created_at: field!("created_at"),
        updated_at: field!("updated_at"),
    })
}

pub(super) async fn trigger_owner(
    query: &mut impl MysqlQuery,
    row: &MessageRow,
) -> MysqlResult<Option<i64>> {
    if row.trigger_message_id.is_empty() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {DEDUP_COLUMNS} \nFROM project_chat_messages \n\
         WHERE project_chat_messages.message_id = {} AND project_chat_messages.project_id = {} \
         AND project_chat_messages.task_id = {} AND project_chat_messages.sender_type = 'user' \n LIMIT 1",
        mysql_literal(&row.trigger_message_id),
        mysql_literal(&row.project_id),
        mysql_literal(&row.task_id),
    );
    let trigger: Option<MysqlRow> = query.fetch_optional(sql, ()).await?;
    Ok(trigger
        .map(|row| row.get_required::<String>("project_chat_messages_sender_id"))
        .transpose()?
        .and_then(|id| id.parse().ok()))
}

#[derive(FromMysqlRow)]
pub(super) struct AgentIdentity {
    #[mysql(rename = "loop_items_created_by_user_id")]
    pub(super) creator: Option<i64>,
    #[mysql(rename = "loop_items_metadata")]
    pub(super) metadata: Option<Json<Value>>,
}

pub(super) async fn agent_identity(
    query: &mut impl MysqlQuery,
    row: &MessageRow,
) -> MysqlResult<Option<AgentIdentity>> {
    if row.agent_id.is_empty() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.cloud_project_id = {} \
         AND loop_items.resource_type IN ('chat_agent') \n LIMIT 1",
        mysql_literal(&row.agent_id),
        mysql_literal(&row.project_id),
    );
    query.fetch_optional(sql, ()).await
}

// Match SQLAlchemy's nullable JSON string and boolean projections.
fn publication_sql(project_id: &str, item_id: &str, allowed: &str) -> String {
    let activity = r#"JSON_EXTRACT(project_chat_messages.metadata, '$.\"collaboration_execution_activity_id\"')"#;
    let source = format!("CASE {activity} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({activity}) END");
    let boolean = |field: &str| {
        format!(
            r#"CASE JSON_EXTRACT(project_chat_messages.metadata, '$.\"{field}\"') WHEN 'null' THEN NULL WHEN true THEN true ELSE false END"#
        )
    };
    let started = boolean("collaboration_turn_start");
    let public = boolean("collaboration_public_reply");
    format!(
        "SELECT CAST({source} AS CHAR CHARACTER SET utf8mb4) AS anon_1, project_chat_messages.content AS project_chat_messages_content, \
         {started} AS anon_2 \nFROM project_chat_messages \nWHERE project_chat_messages.project_id = {} \
         AND project_chat_messages.task_id = {} AND project_chat_messages.sender_type = 'agent' \
         AND {DELETED_AT_UNSET} AND {public} IS true AND {source} IN ({allowed})",
        mysql_literal(project_id),
        mysql_literal(item_id)
    )
}

pub(super) async fn suppress_published_content(
    query: &mut impl MysqlQuery,
    project_id: &str,
    item_id: &str,
    views: &mut [Value],
) -> MysqlResult<()> {
    let activities = PyStrSetOrder::from_values(views.iter().filter_map(|view| {
        (view["sender"]["type"] == "agent"
            && view["content"]
                .as_str()
                .is_some_and(|body| !body.is_empty())
            && view["metadata"]["execution_dispatch"] != "comment_only")
            .then(|| view["messageId"].as_str())
            .flatten()
    }))
    .order();
    if activities.is_empty() {
        return Ok(());
    }

    #[derive(FromMysqlRow)]
    struct Published {
        #[mysql(rename = "anon_1")]
        activity: String,
        #[mysql(rename = "project_chat_messages_content")]
        content: String,
        #[mysql(rename = "anon_2")]
        started: Option<i8>,
    }
    let allowed = activities
        .iter()
        .map(|id| mysql_literal(id))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = publication_sql(project_id, item_id, &allowed);
    let published: Vec<Published> = query.fetch_all(sql, ()).await?;
    let started: HashSet<&str> = published
        .iter()
        .filter(|row| row.started == Some(1))
        .map(|row| row.activity.as_str())
        .collect();
    let content: HashSet<(&str, &str)> = published
        .iter()
        .map(|row| (row.activity.as_str(), row.content.as_str()))
        .collect();
    for view in views {
        let id = view["messageId"].as_str().unwrap_or_default();
        let body = view["content"].as_str().unwrap_or_default();
        if started.contains(id) || content.contains(&(id, body)) {
            view["content"] = json!("");
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS"]
async fn publication_reads_json_activity_ids_as_text() -> anyhow::Result<()> {
    crate::migrations::mysql_tests::isolated(async |mut mysql| {
        mysql.execute("CREATE TABLE project_chat_messages(project_id VARCHAR(30), task_id VARCHAR(30), sender_type VARCHAR(20), content TEXT, metadata JSON, deleted_at DATETIME)",()).await?;
        mysql.execute("INSERT INTO project_chat_messages VALUES ('p','t','agent','answer',?,NULL)",(Json(json!({
            "collaboration_execution_activity_id":"activity-测试",
            "collaboration_turn_start":true,"collaboration_public_reply":true
        })),)).await?;
        let mut views = ["activity-测试","another"].map(|id|json!({"messageId":id,"sender":{"type":"agent"},"content":"prior update"}));
        suppress_published_content(&mut mysql,"p","t",&mut views).await?;
        assert_eq!(views[0]["content"],"");
        assert_eq!(views[1]["content"],"prior update");
        Ok(())
    }).await
}

#[derive(Default)]
pub(super) struct PageIdentities {
    pub triggers: std::collections::HashMap<String, i64>,
    pub agents: std::collections::HashMap<String, AgentIdentity>,
}

pub(super) async fn page_identities(
    query: &mut impl MysqlQuery,
    project: &str,
    task: &str,
    rows: &[MessageRow],
) -> MysqlResult<PageIdentities> {
    let mut identities = PageIdentities::default();
    let mut triggers = std::collections::BTreeSet::new();
    let mut agents = std::collections::BTreeSet::new();
    for row in rows.iter().filter(|r| r.sender_type != "user") {
        if !row.trigger_message_id.is_empty() {
            triggers.insert(mysql_literal(&row.trigger_message_id));
        }
        if !row.agent_id.is_empty() {
            agents.insert(mysql_literal(&row.agent_id));
        }
    }
    if !triggers.is_empty() {
        let sql = format!(
            "SELECT message_id, sender_id FROM project_chat_messages \
            WHERE project_id = {} AND task_id = {} AND sender_type = 'user' AND message_id IN ({})",
            mysql_literal(project),
            mysql_literal(task),
            triggers.into_iter().collect::<Vec<_>>().join(", ")
        );
        let records: Vec<MysqlRow> = query.fetch_all(sql, ()).await?;
        for record in records {
            if let Ok(id) = record.get_required::<String>("sender_id")?.parse() {
                identities
                    .triggers
                    .insert(record.get_required("message_id")?, id);
            }
        }
    }
    if !agents.is_empty() {
        let sql = format!(
            "SELECT id, created_by_user_id, metadata FROM loop_items \
            WHERE cloud_project_id = {} AND resource_type = 'chat_agent' AND id IN ({})",
            mysql_literal(project),
            agents.into_iter().collect::<Vec<_>>().join(", ")
        );
        let records: Vec<MysqlRow> = query.fetch_all(sql, ()).await?;
        for record in records {
            identities.agents.insert(
                record.get_required("id")?,
                AgentIdentity {
                    creator: record.get("created_by_user_id")?,
                    metadata: record.get("metadata")?,
                },
            );
        }
    }
    Ok(identities)
}

pub(super) async fn author_names(
    query: &mut impl MysqlQuery,
    ids: std::collections::BTreeSet<i64>,
) -> MysqlResult<std::collections::HashMap<i64, String>> {
    if ids.is_empty() {
        return Ok(Default::default());
    }
    let sql = format!(
        "SELECT id, user_name FROM users WHERE id IN ({})",
        ids.iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(", ")
    );
    let records: Vec<MysqlRow> = query.fetch_all(sql, ()).await?;
    records
        .into_iter()
        .map(|r| {
            Ok((
                i64::from(r.get_required::<i32>("id")?),
                r.get_required("user_name")?,
            ))
        })
        .collect()
}
