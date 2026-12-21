// SPDX-License-Identifier: Apache-2.0
use super::{
    AppState, FastApiError, HashMap, Message, MysqlService, Sender, SessionUser, Snapshot, Value,
    csv, db, json, projection, users_projection,
};
use brz_mysql::MysqlTransaction;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_execution_request::contexts::{SubtaskContextRow, context_brief_payload};
use wegent_task_store::task_store_listing::full_subtask_context_columns;

fn status(body: &Value) -> Result<&str, FastApiError> {
    match body.get("status") {
        Some(Value::String(s))
            if matches!(
                s.as_str(),
                "unread" | "read" | "processing" | "processed" | "archived" | "failed"
            ) =>
        {
            Ok(s)
        }
        Some(raw) => {
            let expected = "'unread', 'read', 'processing', 'processed', 'archived' or 'failed'";
            Err(FastApiError::request_validation([
                json!({"type":"enum","loc":["body","status"],"msg":format!("Input should be {expected}"),"input":raw,"ctx":{"expected":expected}}),
            ]))
        }
        None => Err(FastApiError::request_validation([
            json!({"type":"missing","loc":["body","status"],"msg":"Field required","input":body}),
        ])),
    }
}
fn inject(snapshots: &mut [Snapshot], briefs: HashMap<i64, Value>) {
    for msg in snapshots {
        if msg.attachments.as_ref().is_some_and(|x| !x.is_empty()) {
            continue;
        }
        let found: Vec<_> = msg
            .attachment_context_ids
            .iter()
            .flatten()
            .filter_map(|id| briefs.get(id).cloned())
            .collect();
        if !found.is_empty() {
            msg.attachments = Some(found);
        }
    }
}
async fn enrich(mysql: &MysqlService, snapshots: &mut [Snapshot]) {
    let ids: Vec<i64> = snapshots
        .iter()
        .flat_map(|m| m.attachment_context_ids.iter().flatten().copied())
        .collect();
    if ids.is_empty() {
        return;
    }
    let rows: Vec<SubtaskContextRow> = match mysql
        .fetch_all(
            format!(
                "SELECT {} FROM subtask_contexts WHERE subtask_contexts.id IN ({})",
                full_subtask_context_columns(),
                csv(&ids)
            ),
            (),
        )
        .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error,"queue message attachment lookup failed");
            return;
        }
    };
    let briefs = rows
        .iter()
        .filter(|r| !(r.name.starts_with("inbox_message_") && r.name.ends_with(".md")))
        .map(|r| (r.id, context_brief_payload(r)))
        .collect();
    inject(snapshots, briefs);
}
#[brz_http_server::patch("/api/queue-messages/:message_id/status")]
async fn update_message_status(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    message_id: i64,
    body: Value,
) -> Result<Value, FastApiError> {
    let next = status(&body)?;
    let mysql = &state.mysql;
    let select = format!(
        "SELECT {} FROM queue_messages WHERE queue_messages.id = {message_id}",
        projection()
    );
    transaction_outcome::run(
        mysql,
        async |tx| {
            let current: Message = tx
                .fetch_optional(
                    format!(
                        "{select} AND queue_messages.recipient_user_id = {} LIMIT 1",
                        user.id
                    ),
                    (),
                )
                .await
                .map_err(db)?
                .ok_or_else(|| FastApiError::not_found("404: Queue message not found"))?;
            let mut updates = vec![];
            if current.queue_messages_status != next {
                updates.push(format!("status='{next}'"))
            }
            let updated = chrono::Local::now();
            updates.push(format!(
                "updated_at='{}'",
                super::timestamp(updated.naive_local()).replace('T', " ")
            ));
            if next == "processed" {
                let processed = chrono::Local::now();
                updates.push(format!(
                    "processed_at='{}'",
                    super::timestamp(processed.naive_local()).replace('T', " ")
                ));
            }
            tx.execute(
                format!(
                    "UPDATE queue_messages SET {} WHERE queue_messages.id = {message_id}",
                    updates.join(", ")
                ),
                (),
            )
            .await
            .map_err(db)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await?;
    let columns = super::COLUMNS.join(", queue_messages.");
    let raw: brz_mysql::MysqlRow = mysql.fetch_one(format!("SELECT queue_messages.{columns} FROM queue_messages WHERE queue_messages.id = {message_id}"), ()).await.map_err(db)?;
    let mut message = Message {
        queue_messages_id: raw.get_required("id").map_err(db)?,
        queue_messages_queue_id: raw.get_required("queue_id").map_err(db)?,
        queue_messages_sender_user_id: raw.get_required("sender_user_id").map_err(db)?,
        queue_messages_source_task_id: raw.get_required("source_task_id").map_err(db)?,
        queue_messages_source_subtask_ids: raw.get_required("source_subtask_ids").map_err(db)?,
        queue_messages_content_snapshot: raw.get_required("content_snapshot").map_err(db)?,
        queue_messages_note: raw.get_required("note").map_err(db)?,
        queue_messages_priority: raw.get_required("priority").map_err(db)?,
        queue_messages_status: raw.get_required("status").map_err(db)?,
        queue_messages_process_result: raw.get_required("process_result").map_err(db)?,
        queue_messages_process_task_id: raw.get_required("process_task_id").map_err(db)?,
        queue_messages_process_subscription_id: raw.get("process_subscription_id").map_err(db)?,
        queue_messages_created_at: raw.get_required("created_at").map_err(db)?,
        queue_messages_updated_at: raw.get_required("updated_at").map_err(db)?,
        queue_messages_processed_at: raw.get_required("processed_at").map_err(db)?,
    };
    let sender: Sender = mysql
        .fetch_one(
            format!(
                "SELECT {} FROM users WHERE users.id = {} LIMIT 1",
                users_projection(),
                message.queue_messages_sender_user_id
            ),
            (),
        )
        .await
        .map_err(db)?;
    enrich(mysql, &mut message.queue_messages_content_snapshot.0).await;
    Ok(message.render(&sender))
}
#[test]
fn statuses_are_case_sensitive_and_existing_attachments_win() {
    assert!(status(&json!({"status":"processed"})).is_ok());
    assert!(status(&json!({"status":"PROCESSED"})).is_err());
    let mut items:Vec<Snapshot>=serde_json::from_value(json!([{"role":"USER","content":"","attachmentContextIds":[3,2]},{"role":"USER","content":"","attachmentContextIds":[3],"attachments":[{"id":4}]}])).unwrap();
    inject(
        &mut items,
        HashMap::from([(3, json!({"id":3})), (2, json!({"id":2}))]),
    );
    assert_eq!(items[0].attachments.as_ref().unwrap()[0]["id"], 3);
    assert_eq!(items[1].attachments.as_ref().unwrap()[0]["id"], 4);
}
