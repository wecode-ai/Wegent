//! Execution outcomes and their existing run/activity projections commit together.

use anyhow::Result;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use brz_redis::RedisService;
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_project_notifications::IssueImRecipientResolver;

use super::{
    super::project::{
        completion::{self, Message},
        notifications::{self, Pending},
        store::{self, LIVE, Node},
    },
    model::{Execution, terminal},
};

#[derive(FromMysqlRow)]
struct Run {
    metadata: Json<Value>,
}

#[derive(Default)]
pub(crate) struct Effects {
    pub messages: Vec<Message>,
    pub notices: Vec<Pending>,
}
impl From<Vec<Message>> for Effects {
    fn from(messages: Vec<Message>) -> Self {
        Self {
            messages,
            notices: Vec::new(),
        }
    }
}

pub(super) async fn linked(
    tx: &mut impl MysqlTransaction,
    row: &Execution,
) -> MysqlResult<Option<Message>> {
    let context = row.context();
    if let Some(trigger) = context["comment_trigger_message_id"]
        .as_str()
        .filter(|value| !value.is_empty())
    {
        return tx.fetch_optional(format!("SELECT * FROM project_chat_messages WHERE project_id=? AND task_id=? AND trigger_message_id=? AND sender_type='agent' AND {LIVE} LIMIT 1"), (row.cloud_project_id.as_str(),row.loop_item_id.as_str(),trigger)).await;
    }
    if !row.automation_run_id.is_empty() {
        let run: Option<Run> = tx
            .fetch_optional(
                "SELECT metadata FROM loop_items WHERE id=? AND resource_type='automation_run'",
                (row.automation_run_id.as_str(),),
            )
            .await?;
        if let Some(id) = run
            .as_ref()
            .and_then(|run| run.metadata.0["activity_message_id"].as_str())
            .filter(|value| !value.is_empty())
        {
            let activity:Option<Message>=tx.fetch_optional(format!("SELECT * FROM project_chat_messages WHERE message_id=? AND project_id=? AND {LIVE} LIMIT 1"),(id,row.cloud_project_id.as_str())).await?;
            if activity
                .as_ref()
                .is_some_and(|message| message.metadata.0["execution_id"].as_i64() == Some(row.id))
            {
                return Ok(activity);
            }
        }
    }
    if !row.runtime_device_id.is_empty() && !row.runtime_task_id.is_empty() {
        let conversation = row.conversation_id();
        if conversation != row.runtime_task_id {
            if let Some(activity) =
                wegent_project_coordination::project_chat_message::manager_activity_on(
                    tx,
                    &row.cloud_project_id,
                    &row.loop_item_id,
                    row.id,
                    &row.runtime_device_id,
                    &conversation,
                )
                .await?
            {
                return Ok(Some(activity));
            }
        } else {
            let messages:Vec<Message>=tx.fetch_all(format!("SELECT * FROM project_chat_messages WHERE runtime_device_id=? AND runtime_task_id=? AND sender_type='agent' AND {LIVE} ORDER BY id DESC"),(row.runtime_device_id.as_str(),conversation)).await?;
            if let Some(message) = messages
                .into_iter()
                .find(|message| message.metadata.0["kind"] != "task_ai_subagent")
            {
                return Ok(Some(message));
            }
        }
    }
    let managed: Option<Message> = tx.fetch_optional(
        format!("SELECT * FROM project_chat_messages WHERE message_id=? AND project_id=? AND task_id=? AND {LIVE}"),
        (format!("managed-execution-{}", row.id), row.cloud_project_id.as_str(), row.loop_item_id.as_str()),
    ).await?;
    if managed.is_some() {
        return Ok(managed);
    }
    let messages:Vec<Message>=tx.fetch_all(format!("SELECT * FROM project_chat_messages WHERE project_id=? AND task_id=? AND {LIVE} ORDER BY id DESC LIMIT 20"),(row.cloud_project_id.as_str(),row.loop_item_id.as_str())).await?;
    Ok(messages
        .into_iter()
        .find(|message| message.metadata.0["execution_id"].as_i64() == Some(row.id)))
}

/// Ordinary assignments do not have a comment or automation activity to reuse.
/// The caller holds the execution lock and commits this node with its Task binding.
pub(super) async fn ensure_managed_activity(
    tx: &mut impl MysqlTransaction,
    row: &Execution,
) -> MysqlResult<Message> {
    if let Some(message) = linked(tx, row).await? {
        return Ok(message);
    }
    use crate::socketio::project_chat_messages::{InsertMessage, insert_message_on};
    let message_id = format!("managed-execution-{}", row.id);
    let agent: Option<(String,)> = tx.fetch_optional("SELECT title FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='chat_agent'",(row.agent_id.as_str(),row.cloud_project_id.as_str())).await?;
    let context = row.context();
    let trigger = context["comment_trigger_message_id"]
        .as_str()
        .unwrap_or_default();
    let id = insert_message_on(tx, &InsertMessage {
        message_id: &message_id,
        client_message_id: &message_id,
        project_id: &row.cloud_project_id,
        task_id: &row.loop_item_id,
        sender_type: "agent",
        sender_id: &row.agent_id,
        sender_name: agent.as_ref().map(|(title,)| title.as_str()).unwrap_or_default(),
        message_type: "agent_status",
        content: "",
        metadata: json!({"execution_id": row.id, "executor_type": "project_robot", "run_status": "running", "run_id": notifications::uuid(),
            "dispatch_protocol_version": context["dispatch_protocol_version"], "dispatch_role": context["dispatch_role"]}),
        trigger_message_id: trigger,
        reply_to_message_id: trigger,
        thread_root_message_id: trigger,
        agent_id: &row.agent_id,
        runtime_device_id: "",
        runtime_task_id: "",
        runtime_activity_key: "",
        status: "streaming",
    }).await?;
    tx.fetch_one("SELECT * FROM project_chat_messages WHERE id=?", (id,))
        .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn terminal_on(
    tx: &mut impl MysqlTransaction,
    mysql: &MysqlService,
    row: &Execution,
    status: &str,
    detail: &str,
    note: &str,
    at: NaiveDateTime,
    notify: bool,
) -> MysqlResult<Effects> {
    // A pre-start cancellation may have just written the note on the locked row.
    let revoked = super::model::revoked_cancellation(status, &row.execution_note)
        || super::model::revoked_cancellation(status, note);
    let detail = if revoked { "" } else { detail };
    let origin = row.context();
    if matches!(status, "failed" | "cancelled")
        && let Some(answer) = wegent_project_coordination::project_execution::manager_reply::ManagerAnswer::from_origin(row.id, &origin)
    {
        answer.restore(tx).await?;
    }
    if !revoked && origin["dispatch_role"] == "member" {
        if status == "completed" {
            wegent_project_coordination::project_store::save_member_result(
                tx,
                &row.cloud_project_id,
                &row.loop_item_id,
                row.id,
                detail,
            )
            .await?;
        } else if status == "failed" {
            tx.execute(
                "UPDATE loop_item_executions SET error_message=? WHERE id=?",
                (
                    detail
                        .chars()
                        .take(wegent_runtime_execution::execution_aggregate::ERROR_LIMIT)
                        .collect::<String>(),
                    row.id,
                ),
            )
            .await?;
        }
    }
    let mut output = Vec::new();
    if let Some(mut message) = linked(tx, row).await? {
        if revoked {
            message.content.clear();
        }
        super::activity::finish(tx, &mut message, status, detail).await?;
        save_message(tx, &message).await?;
        let children:Vec<Message>=tx.fetch_all(format!("SELECT * FROM project_chat_messages WHERE project_id=? AND task_id=? AND trigger_message_id=? AND sender_type='agent' AND {LIVE} ORDER BY id"),(message.project_id.as_str(),message.task_id.as_str(),message.message_id.as_str())).await?;
        output.push(message);
        for mut child in children {
            if child.metadata.0["kind"] != "task_ai_subagent"
                || terminal(&child.status)
                || child.status == "canceled"
            {
                continue;
            }
            if revoked {
                child.content.clear();
            }
            child.status = status.to_owned();
            child.message_type = "text".to_owned();
            child.updated_at = crate::socketio::project_chat_messages::database_timestamp(at);
            child.metadata.0["run_status"] = json!(status);
            child.metadata.0["subagent_status"] = json!(status);
            save_message(tx, &child).await?;
            output.push(child);
        }
    }
    if !row.automation_run_id.is_empty() {
        let run_status = match status {
            "completed" => "succeeded",
            "failed" => "failed",
            _ => "cancelled",
        };
        let description = if status == "failed" { detail } else { note };
        let description = if description.trim().is_empty() {
            format!("Run {run_status}.")
        } else {
            description.trim().chars().take(2000).collect()
        };
        // An authorized retry may already be pending without its execution.
        // The previous attempt must not terminate that new run version.
        tx.execute("UPDATE loop_items SET status=?,description=?,completed_at=?,version=version+1,updated_at=UTC_TIMESTAMP(6) \
            WHERE id=? AND resource_type='automation_run' \
            AND COALESCE(CAST(JSON_EXTRACT(metadata,'$.retry_execution_floor_id') AS UNSIGNED),0) < ? \
            AND (status<>? OR description<>? OR NOT(completed_at<=>?))",
            (run_status,description.as_str(),at,row.automation_run_id.as_str(),row.id,run_status,description.as_str(),at)).await?;
    }
    let mut effects = Effects::from(output);
    let stop_note = if row.status == "cancel_requested" {
        &row.execution_note
    } else {
        note
    };
    // A managed task's partial result is not the reason it stopped.
    let notice_detail = if status == "cancelled" {
        wegent_project_notifications::notification_detail(status, stop_note, "")
    } else {
        detail
    };
    if notify
        && !revoked
        && let Some(notice) = notify_on(tx, mysql, row, status, notice_detail).await?
    {
        effects.notices.push(notice);
    }
    Ok(effects)
}

pub(super) async fn save_message(
    tx: &mut impl MysqlTransaction,
    message: &Message,
) -> MysqlResult<()> {
    tx.execute("UPDATE project_chat_messages SET content=?,status=?,message_type=?,metadata=?,updated_at=? WHERE id=?",(message.content.as_str(),message.status.as_str(),message.message_type.as_str(),Json(&message.metadata.0),message.updated_at,message.id)).await?;
    Ok(())
}

pub(super) async fn requeued_on(
    tx: &mut impl MysqlTransaction,
    row: &Execution,
) -> MysqlResult<Vec<Message>> {
    let mut output = Vec::new();
    if let Some(mut message) = linked(tx, row).await? {
        if !message.metadata.0.is_object() {
            message.metadata.0 = json!({});
        }
        message.metadata.0["run_status"] = json!("queued");
        message.status = "pending".to_owned();
        message.runtime_device_id.clear();
        message.runtime_task_id.clear();
        message.updated_at =
            crate::socketio::project_chat_messages::database_timestamp(Utc::now().naive_utc());
        let key = message_key(&message.message_id, false);
        tx.execute("UPDATE project_chat_messages SET metadata=?,status='pending',runtime_device_id='',runtime_task_id='',runtime_activity_key=?,updated_at=? WHERE id=?",(Json(&message.metadata.0),key,message.updated_at,message.id)).await?;
        output.push(message);
    }
    if !row.runtime_device_id.is_empty() && !row.runtime_task_id.is_empty() {
        let messages:Vec<Message>=tx.fetch_all(format!("SELECT * FROM project_chat_messages WHERE runtime_device_id=? AND runtime_task_id=? AND sender_type='agent' AND status='streaming' AND {LIVE}"),(row.runtime_device_id.as_str(),row.conversation_id())).await?;
        for message in messages {
            if output.iter().any(|linked| linked.id == message.id)
                || !message.content.trim().is_empty()
            {
                continue;
            }
            tx.execute("UPDATE project_chat_messages SET deleted_at=UTC_TIMESTAMP(6),runtime_activity_key=? WHERE id=?",(message_key(&message.message_id,true),message.id)).await?;
        }
    }
    if !row.automation_run_id.is_empty() {
        tx.execute("UPDATE loop_items SET status='queued',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND resource_type='automation_run' AND status NOT IN ('succeeded','failed','cancelled')",(row.automation_run_id.as_str(),)).await?;
    }
    Ok(output)
}

fn message_key(id: &str, deleted: bool) -> String {
    let namespace = if deleted { "deleted" } else { "message" };
    Sha256::digest(format!("{namespace}\0{id}").as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(crate) async fn publish(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    effects: Effects,
) -> Result<()> {
    for message in effects.messages {
        match redis {
            Some(redis) => {
                if completion::publish(redis, &message).await.is_err() {
                    tracing::warn!(message_id=%message.message_id,"Committed Robot activity push failed");
                }
            }
            None => {
                tracing::warn!(message_id=%message.message_id,"Committed Robot activity has no Redis transport")
            }
        }
    }
    for notice in effects.notices {
        notifications::deliver(mysql, redis, issue_im_recipient, notice).await;
    }
    Ok(())
}

pub(crate) async fn notify_on(
    tx: &mut impl MysqlTransaction,
    mysql: &MysqlService,
    row: &Execution,
    status: &str,
    detail: &str,
) -> MysqlResult<Option<Pending>> {
    let project: Option<Node> = tx
        .fetch_optional(
            format!(
                "SELECT {} FROM loop_items WHERE id=? AND resource_type='project'",
                store::COLUMNS
            ),
            (row.cloud_project_id.as_str(),),
        )
        .await?;
    let issue: Option<Node> = tx
        .fetch_optional(
            format!(
                "SELECT {} FROM loop_items WHERE id=? AND resource_type='task'",
                store::COLUMNS
            ),
            (row.loop_item_id.as_str(),),
        )
        .await?;
    let (Some(project), Some(issue)) = (project, issue) else {
        return Ok(None);
    };
    tx.execute("SAVEPOINT robot_lifecycle_notification", ())
        .await?;
    let result = notifications::execution_on(
        tx,
        mysql,
        &project,
        &issue,
        row.id,
        row.executor_owner_user_id,
        status,
        detail,
    )
    .await;
    let notice = match result {
        Ok(notice) => notice,
        Err(_) => {
            tx.execute("ROLLBACK TO SAVEPOINT robot_lifecycle_notification", ())
                .await?;
            tracing::warn!(
                execution_id = row.id,
                "Robot lifecycle notification failed; execution transition retained"
            );
            None
        }
    };
    tx.execute("RELEASE SAVEPOINT robot_lifecycle_notification", ())
        .await?;
    Ok(notice)
}

pub(crate) fn projection_owner() -> String {
    fn field(parent: &str, key: &str) -> String {
        let path = format!(
            r#"JSON_EXTRACT(JSON_EXTRACT(CASE WHEN (json_valid(loop_item_executions.execution_payload) = 1) THEN loop_item_executions.execution_payload ELSE '{{}}' END, '$.\"{parent}\"'), '$.\"{key}\"')"#
        );
        format!("coalesce(CASE {path} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({path}) END, '')")
    }
    let dispatch = field("origin_context", "dispatch_kind");
    let executor = field("runtime_selection", "executor_kind");
    format!("({dispatch} != 'collaboration_group' OR {executor} = 'collaboration_group_dispatch')")
}

pub(super) fn terminal_runs() -> String {
    use wegent_python_compat::py_str_set_order::PyStrSetOrder;
    let runs = PyStrSetOrder::from_values(["succeeded", "failed", "cancelled", "skipped"])
        .order()
        .join("', '");
    let executions = PyStrSetOrder::from_values(["completed", "failed", "cancelled"])
        .order()
        .join("', '");
    let owner = projection_owner();
    format!(
        "SELECT loop_items.id AS loop_items_id \n\
         FROM loop_items INNER JOIN (SELECT loop_item_executions.automation_run_id AS automation_run_id, max(loop_item_executions.id) AS execution_id \n\
         FROM loop_item_executions \n\
         WHERE loop_item_executions.automation_run_id != '' AND {owner} GROUP BY loop_item_executions.automation_run_id) AS anon_1 \
         ON anon_1.automation_run_id = loop_items.id INNER JOIN loop_item_executions ON loop_item_executions.id = anon_1.execution_id \n\
         WHERE (loop_items.status NOT IN ('{runs}')) AND loop_item_executions.status IN ('{executions}') \
         AND loop_items.resource_type IN ('automation_run') \n LIMIT 100"
    )
}

pub(crate) async fn repair_terminal(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    runs: Vec<(String,)>,
) -> Result<usize> {
    use wegent_project_coordination::loop_item_executions::{
        ExecutionRow, queue_targets::execution_columns,
    };
    let mut repaired = 0;
    for (run,) in runs {
        let messages = mysql
            .with_transaction(async |tx| {
                let live: Option<(String,)> = tx.fetch_optional(
                    "SELECT id FROM loop_items WHERE id=? AND resource_type='automation_run' AND status NOT IN ('succeeded','failed','cancelled','skipped') FOR UPDATE",
                    (run.as_str(),),
                ).await?;
                if live.is_none() {
                    return Ok(None);
                }
                let current: Option<ExecutionRow> = tx
                    .fetch_optional(
                        format!("SELECT {} FROM loop_item_executions WHERE loop_item_executions.automation_run_id=? AND {} ORDER BY loop_item_executions.id DESC LIMIT 1 FOR UPDATE", execution_columns(), projection_owner()),
                        (run.as_str(),),
                    )
                    .await?;
                let current = current.map(Execution::from);
                let Some(current) = current.filter(|row| row.terminal()) else {
                    return Ok(None);
                };
                let at = current
                    .completed_at
                    .filter(|value| *value > chrono::DateTime::UNIX_EPOCH.naive_utc())
                    .unwrap_or_else(|| Utc::now().naive_utc());
                let detail = if current.status == "failed" {
                    if current.error_message.is_empty() {
                        "Automation execution failed"
                    } else {
                        current.error_message.as_str()
                    }
                } else {
                    current.execution_note.as_str()
                };
                terminal_on(
                    tx,
                    mysql,
                    &current,
                    &current.status,
                    detail,
                    &current.execution_note,
                    at,
                    false,
                )
                .await.map(Some)
            })
            .await?;
        if let Some(messages) = messages {
            publish(mysql, redis, issue_im_recipient, messages).await?;
            repaired += 1;
        }
    }
    Ok(repaired)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[test]
    fn latest_owner_is_selected_before_filtering_terminal_states() {
        let sql = terminal_runs();
        assert!(sql.contains("max(loop_item_executions.id) AS execution_id"));
        assert_eq!(
            sql.matches("json_valid(loop_item_executions.execution_payload)")
                .count(),
            4
        );
        assert!(sql.contains(r#"'$.\"dispatch_kind\"'"#));
        assert!(sql.contains("!= 'collaboration_group' OR"));
        assert!(sql.contains("= 'collaboration_group_dispatch') GROUP BY"));
        assert!(
            sql.find("GROUP BY").unwrap() < sql.find("loop_item_executions.status IN").unwrap()
        );
        assert!(sql.ends_with("LIMIT 100"));
    }

    pub(crate) async fn verify_managed_activity(
        mysql: &brz_mysql::MysqlService,
    ) -> anyhow::Result<()> {
        let mut row = Execution {
            id: 9901,
            loop_item_id: "managed-activity-issue".into(),
            cloud_project_id: "project-1".into(),
            executor_owner_user_id: 7,
            assigner_user_id: 7,
            agent_id: "managed-activity-agent".into(),
            team_id: 74,
            automation_run_id: String::new(),
            execution_environment: "wegent".into(),
            execution_device_id: String::new(),
            runtime_device_id: String::new(),
            runtime_task_id: String::new(),
            status: "queued".into(),
            approval_status: String::new(),
            execution_payload: "{}".into(),
            error_message: String::new(),
            execution_note: String::new(),
            version: 1,
            observed_state: None,
            start_requested_at: None,
            completed_at: None,
        };
        let message = mysql
            .with_transaction(async |tx| {
                let first = ensure_managed_activity(tx, &row).await?;
                let repeated = ensure_managed_activity(tx, &row).await?;
                assert_eq!(first.message_id, repeated.message_id);
                assert_eq!(first.metadata.0["execution_id"], 9901);
                assert_eq!(first.agent_id, row.agent_id);
                assert_eq!(first.message_type, "agent_status");
                assert_eq!(first.status, "streaming");
                for index in 0..21 {
                    tx.execute(
                        "INSERT INTO project_chat_messages(message_id,project_id,task_id,content,metadata,status) VALUES(?,?,?,'',JSON_OBJECT(),'sent')",
                        (format!("managed-later-{index}"),row.cloud_project_id.as_str(),row.loop_item_id.as_str()),
                    ).await?;
                }
                assert_eq!(
                    linked(tx, &row).await?.unwrap().message_id,
                    first.message_id,
                    "Terminal projection must find activities outside the recent-message window"
                );
                Ok(first)
            })
            .await?;
        verify_manager_activity(mysql, row.clone()).await?;
        row.execution_payload =
            json!({"origin_context":{"comment_trigger_message_id":"managed-followup"}}).to_string();
        mysql
            .execute(
                "UPDATE project_chat_messages SET trigger_message_id='managed-followup' WHERE id=?",
                (message.id,),
            )
            .await?;
        row.id = 9902;
        let continuation = mysql
            .with_transaction(async |tx| ensure_managed_activity(tx, &row).await)
            .await?;
        assert_eq!(
            continuation.message_id, message.message_id,
            "An existing reply must not acquire a second activity node"
        );
        Ok(())
    }

    async fn verify_manager_activity(
        mysql: &brz_mysql::MysqlService,
        mut row: Execution,
    ) -> anyhow::Result<()> {
        use wegent_project_coordination::project_chat_message::{
            manager_activity_on, message_activity_key, runtime_activity_key,
        };
        row.id = 9903;
        row.execution_environment = "local".into();
        row.runtime_device_id = "device".into();
        row.runtime_task_id = "manager-dispatch".into();
        row.execution_payload =
            json!({"runtime_selection":{"executor_kind":"collaboration_group_dispatch"}})
                .to_string();
        let conversation = row.conversation_id();
        let original = runtime_activity_key(&row.runtime_device_id, &conversation, "").unwrap();
        mysql.with_transaction(async |tx| {
            for (id, key, status, metadata) in [
                ("initial", original, "streaming", json!({"execution_id":row.id})),
                ("round", message_activity_key("round"), "completed", json!({"activity_type":"manager_assignment"})),
            ] {
                tx.execute(
                    "INSERT INTO project_chat_messages(message_id,project_id,task_id,content,metadata,status,\
                     sender_type,runtime_device_id,runtime_task_id,runtime_activity_key) VALUES(?,?,?,'',?,?,'agent',?,?,?)",
                    (id, row.cloud_project_id.as_str(), row.loop_item_id.as_str(), Json(metadata),
                     status, row.runtime_device_id.as_str(), conversation.as_str(), key),
                ).await?;
            }
            let root = manager_activity_on(
                tx, &row.cloud_project_id, &row.loop_item_id, row.id, &row.runtime_device_id, &conversation,
            ).await?.unwrap();
            assert_eq!(root.message_id, "initial");
            assert_eq!(linked(tx, &row).await?.unwrap().id, root.id);
            row.id += 1;
            assert!(linked(tx, &row).await?.is_none());
            Ok(())
        }).await?;
        Ok(())
    }
}
