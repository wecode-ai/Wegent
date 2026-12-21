// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{AppState, FastApiError};
use brz_mysql::MysqlService;
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use std::collections::HashMap;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};
use wegent_task_views::ExecutorUser;

pub(super) fn db(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error,"work queue query failed");
    FastApiError::unhandled()
}
pub(super) fn timestamp(t: NaiveDateTime) -> String {
    if t.and_utc().timestamp_subsec_micros() == 0 {
        t.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        t.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

pub(super) fn csv(ids: &[i64]) -> String {
    ids.iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}
pub(super) const TOTAL: &str = "!= 'archived'";
pub(super) const UNREAD: &str = "= 'unread'";

async fn grouped(
    mysql: &MysqlService,
    ids: &str,
    condition: &str,
) -> Result<HashMap<i64, i64>, FastApiError> {
    let rows:Vec<(i64,i64)>=mysql.fetch_all(format!(
        "SELECT queue_messages.queue_id AS queue_messages_queue_id, count(queue_messages.id) AS count_1 \
        FROM queue_messages WHERE queue_messages.queue_id IN ({ids}) AND queue_messages.status {condition} \
        GROUP BY queue_messages.queue_id"
    ),()).await.map_err(db)?;
    Ok(rows.into_iter().collect())
}

fn with_defaults(config: &Value, mut defaults: Value) -> Value {
    let Some(map) = config.as_object().filter(|m| !m.is_empty()) else {
        return Value::Null;
    };
    for (key, value) in defaults.as_object_mut().unwrap() {
        if let Some(raw) = map.get(key) {
            *value = raw.clone()
        }
    }
    defaults
}

fn queue(row: &KindRow, total: i64, unread: i64) -> Value {
    let spec = &row.json.0["spec"];
    let auto = with_defaults(
        &spec["autoProcess"],
        json!({"enabled":false,"mode":"subscription","teamRef":null,"modelRef":null,"forceOverrideBotModel":false,"subscriptionRef":null,"triggerMode":"immediate","scheduleInterval":null,"conditions":null}),
    );
    let feedback = with_defaults(
        &spec["resultFeedback"],
        json!({"replyToSender":false,"saveInQueue":true,"sendNotification":false}),
    );
    json!({
        "id":row.id,"name":row.name,
        "displayName":spec["displayName"].as_str().unwrap_or(&row.name),
        "description":spec["description"],"isDefault":spec["isDefault"].as_bool().unwrap_or(false),
        "visibility":spec["visibility"].as_str().unwrap_or("private"),
        "visibleToGroups":spec["visibleToGroups"],"inviteCode":spec["inviteCode"],
        "autoProcess":auto,"resultFeedback":feedback,
        "messageCount":total,"unreadCount":unread,
        "createdAt":row.created_at.map(timestamp),"updatedAt":row.updated_at.map(timestamp)
    })
}

#[brz_http_server::get("/api/work-queues")]
async fn list_queues(
    #[inject(state)] state: &AppState,
    #[auth] user: ExecutorUser,
) -> Result<Value, FastApiError> {
    let uid = user.id;
    let mysql = &state.mysql;
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {uid} AND kinds.kind = 'WorkQueue' \
        AND kinds.namespace = 'default' AND kinds.is_active = true ORDER BY kinds.created_at DESC"
    );
    let mut rows: Vec<KindRow> = mysql.fetch_all(&query, ()).await.map_err(db)?;
    if !rows.iter().any(|r| {
        r.json.0["spec"]["isDefault"] == true && r.json.0["spec"]["visibility"] == "public"
    }) {
        match super::inbox::initialize(mysql, uid, &rows).await {
            Ok(()) => rows = mysql.fetch_all(query, ()).await.map_err(db)?,
            Err(error) => tracing::warn!(%error,"could not initialize default work queue"),
        }
    }
    if rows.is_empty() {
        return Ok(json!({"items":[],"total":0}));
    }
    let ids = csv(&rows.iter().map(|r| r.id).collect::<Vec<_>>());
    let total = grouped(mysql, &ids, TOTAL).await?;
    let unread = grouped(mysql, &ids, UNREAD).await?;
    let items: Vec<_> = rows
        .iter()
        .map(|row| {
            queue(
                row,
                *total.get(&row.id).unwrap_or(&0),
                *unread.get(&row.id).unwrap_or(&0),
            )
        })
        .collect();
    Ok(json!({"items":items,"total":rows.len()}))
}

#[test]
fn queue_config_and_dates_follow_schema_defaults() {
    assert_eq!(
        with_defaults(&json!({}), json!({"enabled":false})),
        Value::Null
    );
    assert_eq!(
        with_defaults(
            &json!({"enabled":true,"extra":1}),
            json!({"enabled":false,"other":null})
        ),
        json!({"enabled":true,"other":null})
    );
    assert_eq!(
        timestamp(chrono::DateTime::UNIX_EPOCH.naive_utc()),
        "1970-01-01T00:00:00"
    );
}
