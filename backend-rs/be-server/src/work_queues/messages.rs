// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::{
    AppState, FastApiError,
    listing::{TOTAL, UNREAD, csv, db, timestamp},
};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlService};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use wegent_identity::{auth::SessionUser, user_reader::users_projection};
use wegent_python_compat::py_set_order::SetOrder;
use wegent_resource_store::kind_rows::KIND_COLUMNS;

const COLUMNS: &[&str] = &[
    "id",
    "queue_id",
    "sender_user_id",
    "recipient_user_id",
    "source_task_id",
    "source_subtask_ids",
    "content_snapshot",
    "note",
    "priority",
    "status",
    "process_result",
    "process_task_id",
    "process_subscription_id",
    "created_at",
    "updated_at",
    "processed_at",
];

#[derive(Deserialize, Default)]
#[serde(default)]
struct Filters {
    status: Option<String>,
    priority: Option<String>,
    sender_user_id: Option<i64>,
    skip: i64,
    limit: Option<i64>,
    sort_by: Option<String>,
    sort_order: Option<String>,
}

fn invalid(field: &str) -> FastApiError {
    FastApiError::validation(
        json!([{"loc":["query",field],"msg":"Invalid value","type":"value_error"}]),
    )
}
impl Filters {
    fn statements(&self, id: i64, user: i32) -> Result<[String; 3], FastApiError> {
        let limit = self.limit.unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err(invalid("limit"));
        }
        if self.skip < 0 {
            return Err(invalid("skip"));
        }
        let base =
            format!("queue_messages.queue_id = {id} AND queue_messages.recipient_user_id = {user}");
        let mut filter = format!("{base} AND queue_messages.status {TOTAL}");
        if let Some(status) = self.status.as_deref() {
            if !matches!(
                status,
                "unread" | "read" | "processing" | "processed" | "archived" | "failed"
            ) {
                return Err(invalid("status"));
            }
            filter.push_str(&format!(" AND queue_messages.status = '{status}'"));
        }
        if let Some(priority) = self.priority.as_deref() {
            if !matches!(priority, "low" | "normal" | "high") {
                return Err(invalid("priority"));
            }
            filter.push_str(&format!(" AND queue_messages.priority = '{priority}'"));
        }
        if let Some(sender) = self.sender_user_id.filter(|id| *id != 0) {
            filter.push_str(&format!(" AND queue_messages.sender_user_id = {sender}"));
        }
        let columns = projection();
        let select = format!("SELECT {columns} FROM queue_messages WHERE {filter}");
        let sort = self
            .sort_by
            .as_deref()
            .filter(|col| COLUMNS.contains(col))
            .unwrap_or("created_at");
        let direction = if self.sort_order.as_deref().unwrap_or("desc") == "desc" {
            "DESC"
        } else {
            "ASC"
        };
        Ok([
            format!("SELECT count(*) AS count_1 FROM ({select}) AS anon_1"),
            format!(
                "SELECT count(queue_messages.id) AS count_1 FROM queue_messages WHERE {base} AND queue_messages.status {UNREAD}"
            ),
            format!(
                "{select} ORDER BY queue_messages.{sort} {direction} LIMIT {}, {limit}",
                self.skip
            ),
        ])
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    role: String,
    content: String,
    sender_user_name: Option<String>,
    created_at: Option<String>,
    attachments: Option<Vec<Value>>,
    attachment_context_ids: Option<Vec<i64>>,
}

#[derive(FromMysqlRow)]
struct Message {
    queue_messages_id: i64,
    queue_messages_queue_id: i64,
    queue_messages_sender_user_id: i64,
    queue_messages_source_task_id: i64,
    queue_messages_source_subtask_ids: Json<Vec<i64>>,
    queue_messages_content_snapshot: Json<Vec<Snapshot>>,
    queue_messages_note: String,
    queue_messages_priority: String,
    queue_messages_status: String,
    queue_messages_process_result: Json<Value>,
    queue_messages_process_task_id: i64,
    queue_messages_process_subscription_id: Option<i64>,
    queue_messages_created_at: NaiveDateTime,
    queue_messages_updated_at: NaiveDateTime,
    queue_messages_processed_at: NaiveDateTime,
}
#[derive(FromMysqlRow)]
struct Sender {
    users_id: i64,
    users_user_name: String,
    users_email: Option<String>,
}
impl Message {
    fn render(&self, sender: &Sender) -> Value {
        let result = &self.queue_messages_process_result.0;
        json!({"id":self.queue_messages_id,"queueId":self.queue_messages_queue_id,
 "sender":{"id":sender.users_id,"userName":sender.users_user_name,"email":sender.users_email},
 "sourceTaskId":self.queue_messages_source_task_id,"sourceSubtaskIds":self.queue_messages_source_subtask_ids.0,
 "contentSnapshot":self.queue_messages_content_snapshot.0,"note":self.queue_messages_note,"priority":self.queue_messages_priority,
 "status":self.queue_messages_status,"processResult":result,"processTaskId":self.queue_messages_process_task_id,
 "processSubscriptionId":self.queue_messages_process_subscription_id,"retryCount":result["retry_count"].as_i64().unwrap_or(0),
 "createdAt":timestamp(self.queue_messages_created_at),"updatedAt":timestamp(self.queue_messages_updated_at),"processedAt":timestamp(self.queue_messages_processed_at)})
    }
}

async fn count(mysql: &MysqlService, query: String) -> Result<i64, FastApiError> {
    let (n,): (i64,) = mysql.fetch_one(query, ()).await.map_err(db)?;
    Ok(n)
}

#[brz_http_server::get("/api/work-queues/:queue_id/messages")]
async fn list_messages(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    queue_id: i64,
    query: Query<Filters>,
) -> Result<Value, FastApiError> {
    let uid = user.id;
    let [total_sql, unread_sql, page] = query.statements(queue_id, uid)?;
    let mysql = &state.mysql;
    let owned:Option<brz_mysql::MysqlRow>=mysql.fetch_optional(format!(
 "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {queue_id} AND kinds.user_id = {uid} AND kinds.kind = 'WorkQueue' AND kinds.is_active = true LIMIT 1"),()).await.map_err(db)?;
    if owned.is_none() {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Work queue not found",
        ));
    }
    // get_queue builds both queue counters before the recipient-filtered message page.
    for condition in [TOTAL, UNREAD] {
        count(mysql,format!("SELECT count(queue_messages.id) AS count_1 FROM queue_messages WHERE queue_messages.queue_id = {queue_id} AND queue_messages.status {condition}")).await?;
    }
    let total = count(mysql, total_sql).await?;
    let unread = count(mysql, unread_sql).await?;
    let rows: Vec<Message> = mysql.fetch_all(page, ()).await.map_err(db)?;
    let ids: SetOrder = rows
        .iter()
        .map(|row| row.queue_messages_sender_user_id)
        .collect();
    let senders: Vec<Sender> = if ids.is_empty() {
        vec![]
    } else {
        mysql
            .fetch_all(
                format!(
                    "SELECT {} FROM users WHERE users.id IN ({})",
                    users_projection(),
                    csv(&ids.order())
                ),
                (),
            )
            .await
            .map_err(db)?
    };
    let by_id: HashMap<_, _> = senders.iter().map(|s| (s.users_id, s)).collect();
    let items: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            by_id
                .get(&row.queue_messages_sender_user_id)
                .map(|sender| row.render(sender))
        })
        .collect();
    Ok(json!({"items":items,"total":total,"unreadCount":unread}))
}

#[test]
fn recipient_scope_and_sorting_are_independent_of_unread_count() {
    let filters = Filters {
        priority: Some("normal".into()),
        skip: 2,
        sort_by: Some("unknown".into()),
        ..Default::default()
    };
    let [total, unread, page] = filters.statements(8, 9).unwrap();
    assert!(total.contains("queue_messages.recipient_user_id = 9"));
    assert!(total.contains("queue_messages.priority = 'normal'"));
    assert!(!unread.contains("priority"));
    assert!(page.ends_with("ORDER BY queue_messages.created_at DESC LIMIT 2, 50"));
    assert!(
        Filters {
            limit: Some(101),
            ..Default::default()
        }
        .statements(1, 2)
        .is_err()
    );
}
#[test]
fn snapshot_defaults_missing_optional_fields_to_null() {
    let snapshot: Snapshot =
        serde_json::from_value(json!({"role":"USER","content":"Hello"})).unwrap();
    assert_eq!(
        serde_json::to_value(snapshot).unwrap(),
        json!({"role":"USER","content":"Hello","senderUserName":null,"createdAt":null,"attachments":null,"attachmentContextIds":null})
    );
}

fn projection() -> String {
    COLUMNS
        .iter()
        .map(|column| format!("queue_messages.{column} AS queue_messages_{column}"))
        .collect::<Vec<_>>()
        .join(", ")
}
mod status;
