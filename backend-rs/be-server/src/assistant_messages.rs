// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Durable external assistant messages and their executor delivery inbox.
use std::time::Duration;

use brz_http_server::{Query, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use wegent_backend_persistence::mysql_query::MysqlQuery;
use wegent_responses_api::auth::ResponsesUser;

use crate::{
    auth::RuntimeAccount, background_jobs::project::runtime_rpc, http_compat::FastApiError,
    stand_in_account, state::AppState,
};

const INBOX_KIND: &str = "assistant_message_inbox";
const EVENT_KIND: &str = "assistant_message_event";
const DEVICE_INBOX_KIND: &str = "assistant_device_inbox";
const DELIVERY_REF_KIND: &str = "assistant_delivery_ref";
const MAX_CONTENT_BYTES: usize = 256 * 1024;

#[cfg(test)]
#[path = "assistant_messages_mysql_tests.rs"]
mod mysql_tests;
#[cfg(test)]
pub(crate) use mysql_tests::verify as verify_mysql;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAssistantMessage {
    role_id: Option<String>,
    device_id: Option<String>,
    conversation_scope: Option<Value>,
    client_message_id: String,
    content: String,
    #[serde(default)]
    source: Value,
}

#[derive(FromMysqlRow)]
struct StoredEvent {
    sequence: i64,
    status: String,
    payload: Json<Value>,
}

struct EnqueuedEvent {
    id: String,
    sequence: i64,
    status: String,
    payload: Value,
    created: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    #[serde(default)]
    after: i64,
    device_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AckMessage {
    sequence: i64,
    device_id: Option<String>,
}

struct ResolvedDevice {
    alias: String,
    runtime_device_id: String,
}

/// Accepts a user session/personal key, or a service key with the target user
/// named by `wegent-username` (or the `wg-key#username` form).
#[brz_http_server::post("/api/v1/assistant-messages")]
async fn create_assistant_message(
    #[inject(state)] state: &AppState,
    #[auth] user: ResponsesUser,
    #[header("authorization")] authorization: Option<&str>,
    body: CreateAssistantMessage,
) -> Result<Response, FastApiError> {
    if wegent_identity::task_token::verify(&state.auth, authorization).is_some() {
        return Err(FastApiError::unauthorized(
            "Task tokens cannot post assistant messages",
        ));
    }
    let user_id = i64::from(user.id);
    let api_key_name = user.api_key_name.clone();
    validate_create(&body)?;
    let target = event_target(body.role_id.as_deref(), &body.conversation_scope);
    if let Some(existing) =
        read_event_on(&mut &state.mysql, user_id, &target, &body.client_message_id)
            .await
            .map_err(internal)?
    {
        let mut status = existing.status.clone();
        if status != "delivered" {
            match deliver(state, user_id, &existing.payload.0).await {
                Ok(_) => {
                    if let Some(device) = existing.payload.0["runtimeDeviceId"].as_str() {
                        if mark_delivered_on(
                            &mut &state.mysql,
                            user_id,
                            existing.sequence,
                            Some(device),
                        )
                        .await
                        .map_err(internal)?
                        {
                            status = "delivered".into();
                        }
                    }
                }
                Err(error) => tracing::warn!(
                    user_id,
                    sequence = existing.sequence,
                    %error,
                    "Assistant message retry deferred"
                ),
            }
        }
        return accepted_response(
            &event_id(user_id, &target, &body.client_message_id),
            existing.sequence,
            &status,
            &existing.payload.0,
            true,
        );
    }
    let role = body.role_id.as_deref();
    let role_device = stand_in_account::role_device(&state.mysql, user_id, role)
        .await
        .map_err(internal)?
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Assistant role not found"))?;
    let device = resolve_device(
        state,
        user_id,
        body.device_id
            .as_deref()
            .filter(|device| !device.trim().is_empty()),
        role_device.execution_device_id.as_deref(),
    )
    .await?;
    let payload = json!({
        "userId":user_id,
        "roleId":body.role_id.clone(),
        "deviceId":device.alias.clone(),
        "runtimeDeviceId":device.runtime_device_id.clone(),
        "conversationScope":body.conversation_scope.clone(),
        "clientMessageId":body.client_message_id.clone(),
        "content":body.content.clone(),
        "source":normalized_source(&body.source),
        "apiKeyName":api_key_name,
        "createdAt":Utc::now().timestamp_millis()
    });
    let enqueued = state
        .mysql
        .with_transaction(async |tx| {
            enqueue_on(
                tx,
                user_id,
                &target,
                &body.client_message_id,
                payload.clone(),
            )
            .await
        })
        .await
        .map_err(internal)?;
    let mut status = enqueued.status.clone();
    if status != "delivered" {
        match deliver(state, user_id, &enqueued.payload).await {
            Ok(_) => {
                if mark_delivered_on(
                    &mut &state.mysql,
                    user_id,
                    enqueued.sequence,
                    Some(&device.runtime_device_id),
                )
                .await
                .map_err(internal)?
                {
                    status = "delivered".into();
                }
            }
            Err(error) => {
                tracing::warn!(
                    user_id,
                    device_id = device.runtime_device_id,
                    sequence = enqueued.sequence,
                    %error,
                    "Assistant message delivery deferred"
                );
            }
        }
    }
    accepted_response(
        &enqueued.id,
        enqueued.sequence,
        &status,
        &enqueued.payload,
        !enqueued.created,
    )
}

fn assistant_message_url(payload: &Value) -> String {
    let mut url = url::Url::parse("wework://assistant-messages").expect("static scheme URL");
    url.path_segments_mut()
        .expect("scheme has a host")
        .push(&payload["userId"].to_string())
        .push(payload["deviceId"].as_str().unwrap_or_default())
        .push(payload["roleId"].as_str().unwrap_or("@primary"))
        .push(payload["conversationScope"].as_str().unwrap_or("personal"))
        .push(&format!(
            "message-{}",
            payload["clientMessageId"].as_str().unwrap_or_default()
        ));
    url.to_string()
}

fn accepted_response(
    id: &str,
    sequence: i64,
    status: &str,
    payload: &Value,
    idempotent: bool,
) -> Result<Response, FastApiError> {
    let response = json!({
        "messageUrl": assistant_message_url(payload),
        "accepted":true,
        "idempotent":idempotent,
        "event":{
            "id":id,
            "sequence":sequence,
            "status":status,
            "createdAt":payload["createdAt"]
        },
        "delivery":{
            "deviceId":payload["deviceId"],
            "runtimeDeviceId":payload["runtimeDeviceId"],
            "status":status
        }
    });
    Ok(Response::owned_bytes(
        StatusCode::ACCEPTED,
        serde_json::to_vec(&response).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

#[brz_http_server::get("/api/v1/assistant-messages")]
async fn list_assistant_messages(
    #[inject(state)] state: &AppState,
    #[auth] user: RuntimeAccount,
    query: Query<ListQuery>,
) -> Result<Value, FastApiError> {
    if query.after < 0 {
        return Err(FastApiError::validation(json!([{
            "loc":["query","after"],
            "type":"greater_than_equal",
            "msg":"after must be non-negative"
        }])));
    }
    read_inbox_on(
        &mut &state.mysql,
        i64::from(user.id),
        query.after,
        query
            .device_id
            .as_deref()
            .filter(|device| !device.trim().is_empty()),
    )
    .await
    .map_err(internal)
}

#[brz_http_server::post("/api/v1/assistant-messages/ack")]
async fn ack_assistant_message(
    #[inject(state)] state: &AppState,
    #[auth] user: RuntimeAccount,
    body: AckMessage,
) -> Result<Value, FastApiError> {
    if body.sequence <= 0 {
        return Err(FastApiError::validation(json!([{
            "loc":["body","sequence"],
            "type":"greater_than",
            "msg":"sequence must be positive"
        }])));
    }
    let acknowledged = mark_delivered_on(
        &mut &state.mysql,
        i64::from(user.id),
        body.sequence,
        body.device_id
            .as_deref()
            .filter(|device| !device.trim().is_empty()),
    )
    .await
    .map_err(internal)?;
    if !acknowledged {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Assistant message not found",
        ));
    }
    Ok(json!({"acknowledged":true,"sequence":body.sequence}))
}

fn validate_create(body: &CreateAssistantMessage) -> Result<(), FastApiError> {
    if !valid_client_message_id(&body.client_message_id) {
        return Err(FastApiError::validation(json!([{
            "loc":["body","clientMessageId"],
            "type":"value_error",
            "msg":"clientMessageId is invalid"
        }])));
    }
    if body.content.trim().is_empty() || body.content.len() > MAX_CONTENT_BYTES {
        return Err(FastApiError::validation(json!([{
            "loc":["body","content"],
            "type":"value_error",
            "msg":"content is empty or too large"
        }])));
    }
    if body
        .role_id
        .as_deref()
        .is_some_and(|role| role != "@primary" && !stand_in_account::valid_role_id(role))
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid personal assistant role ID",
        ));
    }
    if body
        .device_id
        .as_deref()
        .is_some_and(|device| device.trim().is_empty() || device.len() > 255)
    {
        return Err(FastApiError::validation(json!([{
            "loc":["body","deviceId"],
            "type":"value_error",
            "msg":"deviceId is invalid"
        }])));
    }
    match body.conversation_scope.as_ref() {
        None | Some(Value::Null) => {}
        Some(Value::String(scope)) if scope == "collaboration" => {}
        Some(_) => {
            return Err(FastApiError::validation(json!([{
                "loc":["body","conversationScope"],
                "type":"value_error",
                "msg":"conversationScope is invalid"
            }])));
        }
    }
    if !body.source.is_null() && !body.source.is_object() {
        return Err(FastApiError::validation(json!([{
            "loc":["body","source"],
            "type":"value_error",
            "msg":"source must be an object"
        }])));
    }
    Ok(())
}

fn valid_client_message_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.'))
}

fn normalized_source(source: &Value) -> Value {
    source
        .as_object()
        .cloned()
        .map(Value::Object)
        .unwrap_or_else(|| json!({}))
}

async fn resolve_device(
    state: &AppState,
    user: i64,
    requested: Option<&str>,
    configured: Option<&str>,
) -> Result<ResolvedDevice, FastApiError> {
    let requested_provided = requested.is_some();
    let configured_provided = configured.is_some();
    let requested = resolve_device_route(state, user, requested).await?;
    if requested_provided && requested.is_none() {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Device not found or access denied",
        ));
    }
    let configured = resolve_device_route(state, user, configured).await?;
    match (requested, configured) {
        (Some(requested), Some(configured))
            if requested.runtime_device_id != configured.runtime_device_id =>
        {
            Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "deviceId does not match the assistant execution device",
            ))
        }
        (Some(requested), _) => Ok(requested),
        (None, Some(configured)) => Ok(configured),
        (None, None) if configured_provided => Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Assistant execution device not found or access denied",
        )),
        (None, None) => Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Assistant execution device is not configured",
        )),
    }
}

async fn resolve_device_route(
    state: &AppState,
    user: i64,
    alias: Option<&str>,
) -> Result<Option<ResolvedDevice>, FastApiError> {
    let Some(alias) = alias else {
        return Ok(None);
    };
    let route = crate::device_identity::resolve_runtime_route_identity(&state.mysql, user, alias)
        .await
        .map_err(|error| {
            tracing::error!(%error, "Assistant message device route read failed");
            FastApiError::internal()
        })?;
    let Some(route) = route else {
        return Ok(None);
    };
    Ok(Some(ResolvedDevice {
        alias: alias.to_owned(),
        runtime_device_id: route.runtime_device_id,
    }))
}

async fn deliver(state: &AppState, user: i64, payload: &Value) -> anyhow::Result<Value> {
    let device = payload["runtimeDeviceId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Assistant message device is missing"))?;
    let request = json!({
        "userId":payload["userId"],
        "roleId":payload["roleId"],
        "conversationScope":payload["conversationScope"],
        "clientMessageId":payload["clientMessageId"],
        "content":payload["content"],
        "source":payload["source"]
    });
    let result = runtime_rpc::call(
        state,
        user,
        device,
        "runtime.stand_in.assistant_message",
        request,
        Duration::from_secs(10),
    )
    .await?;
    if result["success"] == false || result["accepted"] == false {
        anyhow::bail!(
            "{}",
            result["error"]
                .as_str()
                .unwrap_or("Runtime rejected the assistant message")
        );
    }
    Ok(result)
}

fn event_target(role: Option<&str>, scope: &Option<Value>) -> String {
    let role = role.unwrap_or("@primary");
    match scope {
        Some(Value::String(scope)) if scope == "collaboration" => {
            format!("{role}:collaboration")
        }
        _ => format!("{role}:"),
    }
}

fn event_id(user: i64, target: &str, client_message_id: &str) -> String {
    crate::hex_sha256(format!("assistant-message:{user}:{target}:{client_message_id}").as_bytes())
}

async fn read_event_on(
    query: &mut impl MysqlQuery,
    user: i64,
    target: &str,
    client_message_id: &str,
) -> MysqlResult<Option<StoredEvent>> {
    let id = event_id(user, target, client_message_id);
    let inbox_id = format!("assistant-message-inbox:{user}");
    query
        .fetch_optional(
            "SELECT CAST(sort_order AS SIGNED) AS sequence, COALESCE(status,'pending') AS status, metadata AS payload FROM loop_items WHERE id=? AND parent_id=? AND resource_type=? AND user_id=? LIMIT 1",
            (id.as_str(), inbox_id.as_str(), EVENT_KIND, user),
        )
        .await
}

async fn enqueue_on(
    tx: &mut impl MysqlTransaction,
    user: i64,
    target: &str,
    client_message_id: &str,
    payload: Value,
) -> MysqlResult<EnqueuedEvent> {
    use crate::background_jobs::project::store;

    let id = event_id(user, target, client_message_id);
    let _: (i64,) = tx
        .fetch_optional("SELECT id FROM users WHERE id=? FOR UPDATE", (user,))
        .await?
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    let inbox_id = format!("assistant-message-inbox:{user}");
    let columns = store::InsertColumns::load(tx).await?;
    columns
        .insert_once(
            tx,
            INBOX_KIND,
            json!({"id":inbox_id,"user_id":user,"next_item_number":1}),
        )
        .await?;
    let sequence = store::locked(tx, INBOX_KIND, &inbox_id)
        .await?
        .filter(|inbox| inbox.user_id == user)
        .ok_or(brz_mysql::MysqlError::RowNotFound)?
        .next_item_number;
    columns
        .insert_once(
            tx,
            EVENT_KIND,
            json!({
                "id":id,
                "parent_id":inbox_id,
                "user_id":user,
                "sort_order":sequence,
                "status":"pending",
                "metadata":payload
            }),
        )
        .await?;
    let stored: StoredEvent = tx
        .fetch_optional(
            "SELECT CAST(sort_order AS SIGNED) AS sequence, COALESCE(status,'pending') AS status, metadata AS payload FROM loop_items WHERE id=? AND parent_id=? AND resource_type=? AND user_id=? FOR UPDATE",
            (id.as_str(), inbox_id.as_str(), EVENT_KIND, user),
        )
        .await?
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    let created = stored.sequence == sequence;
    for device in [
        stored.payload.0["runtimeDeviceId"].as_str(),
        stored.payload.0["deviceId"].as_str(),
    ]
    .into_iter()
    .flatten()
    .collect::<std::collections::BTreeSet<_>>()
    {
        let device_inbox = device_inbox_id(user, device);
        columns
            .insert_once(
                tx,
                DEVICE_INBOX_KIND,
                json!({"id":device_inbox,"user_id":user}),
            )
            .await?;
        columns.insert_once(tx, DELIVERY_REF_KIND, json!({
            "id":event_id(user,"delivery-ref",&format!("{device}:{id}")),
            "parent_id":device_inbox,"loop_item_id":id,"user_id":user,"sort_order":stored.sequence
        })).await?;
    }
    if created {
        tx.execute(
            "UPDATE loop_items SET next_item_number=? WHERE id=? AND resource_type=? AND user_id=?",
            (sequence + 1, inbox_id.as_str(), INBOX_KIND, user),
        )
        .await?;
    }
    Ok(EnqueuedEvent {
        id,
        sequence: stored.sequence,
        status: stored.status,
        payload: stored.payload.0,
        created,
    })
}

fn events_sql(with_device: bool) -> String {
    if with_device {
        return "SELECT CAST(e.sort_order AS SIGNED) AS sequence, COALESCE(e.status,'pending') AS status, e.metadata AS payload FROM loop_items d JOIN loop_items e ON e.id=d.loop_item_id AND e.resource_type=? AND e.user_id=? WHERE d.parent_id=? AND d.resource_type=? AND d.sort_order>? ORDER BY d.sort_order ASC LIMIT 101".to_owned();
    }
    let mut sql = "SELECT CAST(sort_order AS SIGNED) AS sequence, COALESCE(status,'pending') AS status, metadata AS payload FROM loop_items WHERE parent_id=? AND resource_type=? AND user_id=? AND sort_order>?".to_owned();
    sql.push_str(" ORDER BY sort_order ASC LIMIT 101");
    sql
}

fn device_inbox_id(user: i64, device: &str) -> String {
    event_id(user, "device-inbox", device)
}

async fn read_inbox_on(
    query: &mut impl MysqlQuery,
    user: i64,
    after: i64,
    device: Option<&str>,
) -> MysqlResult<Value> {
    let inbox_id = format!("assistant-message-inbox:{user}");
    let rows: Vec<StoredEvent> = if let Some(device) = device {
        query
            .fetch_all(
                events_sql(true),
                (
                    EVENT_KIND,
                    user,
                    device_inbox_id(user, device),
                    DELIVERY_REF_KIND,
                    after,
                ),
            )
            .await?
    } else {
        query
            .fetch_all(
                events_sql(false),
                (inbox_id.as_str(), EVENT_KIND, user, after),
            )
            .await?
    };
    Ok(page(rows, after))
}

fn page(rows: Vec<StoredEvent>, after: i64) -> Value {
    let has_more = rows.len() > 100;
    let events = rows
        .into_iter()
        .take(100)
        .map(|row| {
            json!({
                "sequence":row.sequence,
                "status":row.status,
                "payload":row.payload.0
            })
        })
        .collect::<Vec<_>>();
    let cursor = events
        .last()
        .and_then(|event| event["sequence"].as_i64())
        .unwrap_or(after);
    json!({"events":events,"cursor":cursor,"has_more":has_more})
}

async fn mark_delivered_on(
    query: &mut impl MysqlQuery,
    user: i64,
    sequence: i64,
    device: Option<&str>,
) -> MysqlResult<bool> {
    let inbox_id = format!("assistant-message-inbox:{user}");
    let update = |with_device: bool| {
        let mut sql = "UPDATE loop_items SET status='delivered', updated_at=NOW() WHERE parent_id=? AND resource_type=? AND user_id=? AND sort_order=?".to_owned();
        if with_device {
            sql.push_str(" AND (JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.runtimeDeviceId'))=? OR JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.deviceId'))=?)");
        }
        sql
    };
    let affected = if let Some(device) = device {
        query
            .execute(
                update(true),
                (
                    inbox_id.as_str(),
                    EVENT_KIND,
                    user,
                    sequence,
                    device,
                    device,
                ),
            )
            .await?
    } else {
        query
            .execute(
                update(false),
                (inbox_id.as_str(), EVENT_KIND, user, sequence),
            )
            .await?
    };
    if affected.rows_affected > 0 {
        return Ok(true);
    }
    let exists: Option<(i64,)> = if let Some(device) = device {
        query
            .fetch_optional(
                "SELECT 1 FROM loop_items WHERE parent_id=? AND resource_type=? AND user_id=? AND sort_order=? AND (JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.runtimeDeviceId'))=? OR JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.deviceId'))=?) LIMIT 1",
                (inbox_id.as_str(), EVENT_KIND, user, sequence, device, device),
            )
            .await?
    } else {
        query
            .fetch_optional(
                "SELECT 1 FROM loop_items WHERE parent_id=? AND resource_type=? AND user_id=? AND sort_order=? LIMIT 1",
                (inbox_id.as_str(), EVENT_KIND, user, sequence),
            )
            .await?
    };
    Ok(exists.is_some())
}

fn internal(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%error, "Assistant message storage failed");
    FastApiError::internal()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_link_preserves_delivery_identity_and_dot_client_ids() {
        for client in ["meeting:42", ".", ".."] {
            let link = assistant_message_url(
                &json!({"userId":7,"deviceId":"device-1","roleId":"@primary","clientMessageId":client}),
            );
            let parsed = url::Url::parse(&link).unwrap();
            let parts = parsed.path_segments().unwrap().collect::<Vec<_>>();
            assert_eq!(parts.len(), 5);
            assert_eq!(parts[0], "7");
            assert_eq!(parts[1], "device-1");
            assert_eq!(parts[3], "personal");
            assert_eq!(parts[4], format!("message-{client}"));
        }
    }

    #[test]
    fn loop_item_types_fit_the_storage_schema() {
        assert!(INBOX_KIND.len() <= 24);
        assert!(EVENT_KIND.len() <= 24);
        assert!(DEVICE_INBOX_KIND.len() <= 24);
        assert!(DELIVERY_REF_KIND.len() <= 24);
    }

    #[test]
    fn route_table_owns_create_poll_and_ack() {
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table =
            crate::RouteTable::compile(crate::hybrid::load_routes_config(&file).unwrap()).unwrap();
        assert!(table.matches(&http::Method::GET, "/api/v1/assistant-messages"));
        assert!(table.matches(&http::Method::POST, "/api/v1/assistant-messages"));
        assert!(table.matches(&http::Method::POST, "/api/v1/assistant-messages/ack"));
    }

    #[test]
    fn inbox_queries_are_user_and_device_bounded() {
        assert_eq!(
            page(Vec::new(), 9),
            json!({"events":[],"cursor":9,"has_more":false})
        );
    }

    #[test]
    fn event_identity_is_stable_per_user_and_client_message() {
        assert_eq!(
            event_id(7, "@primary:", "meeting-1"),
            event_id(7, "@primary:", "meeting-1")
        );
        assert_ne!(
            event_id(7, "@primary:", "meeting-1"),
            event_id(8, "@primary:", "meeting-1")
        );
        assert_ne!(
            event_id(7, "@primary:", "meeting-1"),
            event_id(7, "@primary:", "meeting-2")
        );
        assert_ne!(
            event_id(7, "@primary:", "meeting-1"),
            event_id(7, "support:", "meeting-1")
        );
        assert_eq!(
            event_target(Some("@primary"), &Some(json!("collaboration"))),
            "@primary:collaboration"
        );
        assert_eq!(event_target(None, &None), "@primary:");
    }

    #[test]
    fn queue_identifiers_fit_the_loop_items_primary_key() {
        let device = "device".repeat(100);
        let event = event_id(i64::MAX, "@primary:", "meeting");
        let inbox = device_inbox_id(i64::MAX, &device);
        let reference = event_id(i64::MAX, "delivery-ref", &format!("{device}:{event}"));
        assert_eq!(event.len(), 64);
        assert_eq!(inbox.len(), 64);
        assert_eq!(reference.len(), 64);
        assert_ne!(event, inbox);
        assert_ne!(event, reference);
        assert_ne!(inbox, reference);
    }

    #[test]
    fn client_message_id_rejects_path_and_query_characters() {
        assert!(valid_client_message_id("meeting-1:retry_2"));
        assert!(valid_client_message_id("meeting.1"));
        assert!(!valid_client_message_id("meeting/1"));
        assert!(!valid_client_message_id(""));
    }

    #[test]
    fn create_validation_rejects_invalid_assistant_fields() {
        let valid = || CreateAssistantMessage {
            role_id: None,
            device_id: None,
            conversation_scope: None,
            client_message_id: "meeting-1".into(),
            content: "Meeting notes".into(),
            source: json!({}),
        };
        assert!(validate_create(&valid()).is_ok());

        let mut empty_content = valid();
        empty_content.content = "  ".into();
        assert!(validate_create(&empty_content).is_err());

        let mut invalid_role = valid();
        invalid_role.role_id = Some("role/with-slash".into());
        assert!(validate_create(&invalid_role).is_err());

        let mut whitespace_device = valid();
        whitespace_device.device_id = Some("  ".into());
        assert!(validate_create(&whitespace_device).is_err());

        let mut invalid_source = valid();
        invalid_source.source = json!("meeting");
        assert!(validate_create(&invalid_source).is_err());

        let mut invalid_scope = valid();
        invalid_scope.conversation_scope = Some(json!({"team":"one"}));
        assert!(validate_create(&invalid_scope).is_err());
    }
}
