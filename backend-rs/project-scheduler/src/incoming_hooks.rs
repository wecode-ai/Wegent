// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/v1/incoming-hooks/{token}` — public project event ingestion.
//!
//! Mirrors `app.api.endpoints.project_incoming_hooks.receive_project_incoming_hook`
//! (`public_router` mounted at `/v1/incoming-hooks`) and
//! `project_incoming_hook_service.receive`
//! (`app/services/project_incoming_hooks.py:313-405`):
//! 1. `loop_items` public-id lookup filtered to `resource_type='incoming_hook'`
//!    and the unset-`deleted_at` sentinel set — a miss is 404
//!    "Event subscription not found".
//! 2. A non-`active` subscription is 410 "Event subscription is disabled";
//!    a collection mode outside `webhook`/`hybrid` is 405 "Event subscription
//!    does not accept webhook delivery".
//! 3. `parse_incoming_body`: 1 MiB cap, UTF-8, non-empty, JSON object (unless
//!    the content type announces JSON) — every failure is 400 with the
//!    source's message.
//! 4. The delivery identity is `sha256(f"{hook.id}:{source_type}:{delivery_id}")`
//!    truncated to 36 hex characters; `delivery_id` is the first non-empty
//!    `x-github-delivery`, `x-gitlab-event-uuid`, `idempotency-key`,
//!    `x-request-id`, else `sha256(raw_body)`.
//! 5. An event with that public id already exists -> the duplicate receipt.
//! 6. Return the inserted ID after commit. On a duplicate key, resolve the
//!    winning event on the writer after rollback.
//!
//! The route is unauthenticated: the source's public router declares no
//! security dependency, so the token is the only credential.
use brz_http_server::{Body, Response, StatusCode};
use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction, RequestMysql};
use serde::Serialize;
use serde_json::{Map, Value, json};

use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_http_compat::FastApiError;
use wegent_project_coordination::cloud_projects::LOOP_ITEMS_COLUMNS;
use wegent_project_coordination::loop_node_storage::LoopNodeSchema;
use wegent_project_coordination::project_store::id as numeric_id;
use wegent_python_compat::json_compat::python_json_value;
use wegent_storage::s3_signing::hex_sha256;

/// `parse_incoming_body`'s `MAX_BODY_BYTES`.
const MAX_BODY_BYTES: usize = 1_048_576;
/// `_event_metadata`'s `MAX_STORED_PAYLOAD_BYTES`.
const MAX_STORED_PAYLOAD_BYTES: usize = 65_536;
/// `_event_metadata` always starts a webhook event at attempt `0`.
const INITIAL_ATTEMPT_COUNT: i64 = 0;

const INCOMING_HOOK: &str = "incoming_hook";
const INCOMING_EVENT: &str = "incoming_event";

/// One `loop_items` subscription row, selected with the source's labeled
/// projection. Only the fields `receive` reads are decoded.
#[derive(Debug, FromMysqlRow)]
struct HookRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_cloud_project_id")]
    cloud_project_id: Option<String>,
    #[mysql(rename = "loop_items_status")]
    status: Option<String>,
    #[mysql(rename = "loop_items_source")]
    source: Option<String>,
    #[mysql(rename = "loop_items_created_by_user_id")]
    created_by_user_id: Option<i32>,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<OpaqueJson>>,
}

/// The hook metadata document (`metadata_json` on the source model).
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct HookMetadata {
    source_type: Option<String>,
    collection_mode: Option<String>,
}

/// The existing-event duplicate probe reads the row id and source.
#[derive(Debug, FromMysqlRow)]
struct ExistingEventRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_source")]
    source: Option<String>,
}

/// `ProjectIncomingReceipt`: aliases render `eventId`; field order follows the
/// source model, and `reason` keeps its explicit JSON `null`.
#[derive(Debug, Serialize)]
struct ProjectIncomingReceipt {
    status: &'static str,
    provider: String,
    #[serde(rename = "eventId")]
    event_id: String,
    reason: Option<String>,
}

impl ProjectIncomingReceipt {
    fn accepted(provider: String, event_id: String) -> Self {
        Self {
            status: "accepted",
            provider,
            event_id,
            reason: None,
        }
    }

    fn duplicate(provider: String, event_id: String) -> Self {
        Self {
            status: "duplicate",
            provider,
            event_id,
            reason: None,
        }
    }
}

/// `db.query(ProjectIncomingHook).filter(public_id == token,
/// loop_datetime_is_unset(deleted_at)).first()`.
fn hook_lookup_sql() -> String {
    format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.public_id = ? AND (loop_items.deleted_at IS NULL OR \
         loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('{INCOMING_HOOK}') \n LIMIT 1"
    )
}

/// `db.query(ProjectIncomingEvent).filter(public_id == event_public_id).first()`
/// — the polymorphic filter, without the deleted-at predicate.
fn event_by_public_id_sql() -> String {
    format!(
        "SELECT loop_items.id AS loop_items_id, loop_items.source AS loop_items_source \
         FROM loop_items WHERE loop_items.public_id = ? AND \
         loop_items.resource_type IN ('{INCOMING_EVENT}') \n LIMIT 1"
    )
}

/// The request headers the source reads on the ingestion path.
struct IncomingHeaders<'a> {
    content_type: &'a str,
    github_event: &'a str,
    github_delivery: &'a str,
    gitlab_event: &'a str,
    gitlab_event_uuid: &'a str,
    idempotency_key: &'a str,
    request_id: &'a str,
    event_type: &'a str,
}

/// POST /api/v1/incoming-hooks/{token}: the public ingestion free function.
#[brz_http_server::post("/api/v1/incoming-hooks/:token", access = public, group = project_scheduler_ingress)]
#[allow(clippy::too_many_arguments)]
async fn receive_project_incoming_hook(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    token: &str,
    #[header("content-type")] content_type: Option<&str>,
    #[header("x-github-event")] github_event: Option<&str>,
    #[header("x-github-delivery")] github_delivery: Option<&str>,
    #[header("x-gitlab-event")] gitlab_event: Option<&str>,
    #[header("x-gitlab-event-uuid")] gitlab_event_uuid: Option<&str>,
    #[header("idempotency-key")] idempotency_key: Option<&str>,
    #[header("x-request-id")] request_id: Option<&str>,
    #[header("x-event-type")] event_type: Option<&str>,
    body: Body<'_>,
) -> Result<Response, FastApiError> {
    let headers = IncomingHeaders {
        content_type: content_type.unwrap_or(""),
        github_event: github_event.unwrap_or(""),
        github_delivery: github_delivery.unwrap_or(""),
        gitlab_event: gitlab_event.unwrap_or(""),
        gitlab_event_uuid: gitlab_event_uuid.unwrap_or(""),
        idempotency_key: idempotency_key.unwrap_or(""),
        request_id: request_id.unwrap_or(""),
        event_type: event_type.unwrap_or(""),
    };
    receive(&mysql, token, &headers, body.0).await
}

/// Handler body for `POST /api/v1/incoming-hooks/{token}`.
async fn receive(
    mysql: &impl Mysql,
    token: &str,
    headers: &IncomingHeaders<'_>,
    raw_body: &[u8],
) -> Result<Response, FastApiError> {
    let hook = mysql
        .fetch_optional::<_, _, HookRow>(hook_lookup_sql(), (token,))
        .await
        .map_err(dependency_error)?;
    let Some(hook) = hook else {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Event subscription not found",
        ));
    };
    if hook.status.as_deref() != Some("active") {
        return Err(FastApiError::detail(
            StatusCode::GONE,
            "Event subscription is disabled",
        ));
    }

    let metadata = hook
        .metadata
        .as_ref()
        .and_then(|value| value.0.project::<HookMetadata>())
        .unwrap_or_default();
    let source_type = non_empty(metadata.source_type)
        .or_else(|| non_empty(hook.source.clone()))
        .unwrap_or_default();
    let collection_mode = non_empty(metadata.collection_mode).unwrap_or_default();
    if !matches!(collection_mode.as_str(), "webhook" | "hybrid") {
        return Err(FastApiError::detail(
            StatusCode::METHOD_NOT_ALLOWED,
            "Event subscription does not accept webhook delivery",
        ));
    }

    let payload = parse_incoming_body(raw_body, headers.content_type)
        .map_err(|message| FastApiError::detail(StatusCode::BAD_REQUEST, message))?;
    let event_public_id = event_public_id(&hook.id, &source_type, headers, raw_body);

    let existing = mysql
        .fetch_optional::<_, _, ExistingEventRow>(
            event_by_public_id_sql(),
            (event_public_id.as_str(),),
        )
        .await
        .map_err(dependency_error)?;
    if let Some(existing) = existing {
        return receipt_response(duplicate_receipt(&existing, &source_type));
    }

    let event_id = numeric_id();
    let title = delivery_name(&source_type, headers);
    let event_metadata = event_metadata(&payload, raw_body, headers);
    let cloud_project_id = hook.cloud_project_id.clone().unwrap_or_default();
    let created_by_user_id = hook.created_by_user_id.unwrap_or(0);

    // Resolve nullable fields on the same connection as the write.
    let insert = mysql
        .with_transaction(async |tx| {
            let schema = LoopNodeSchema::load(tx).await?;
            schema
                .insert(
                    tx,
                    std::collections::BTreeMap::from([
                        ("id", quote_sql_literal(&event_id)),
                        ("resource_type", quote_sql_literal(INCOMING_EVENT)),
                        ("cloud_project_id", quote_sql_literal(&cloud_project_id)),
                        ("parent_id", quote_sql_literal(&hook.id)),
                        ("public_id", quote_sql_literal(&event_public_id)),
                        ("title", quote_sql_literal(&title)),
                        ("created_by_user_id", created_by_user_id.to_string()),
                        ("source", quote_sql_literal(&source_type)),
                        ("status", "'received'".into()),
                        ("metadata", quote_sql_literal(&event_metadata)),
                    ]),
                )
                .await
        })
        .await;
    match insert {
        // The ID was supplied to INSERT. A replica may not see it yet.
        Ok(()) => receipt_response(ProjectIncomingReceipt::accepted(source_type, event_id)),
        Err(error) if is_duplicate_key(&error) => {
            // After rollback, use a fresh writer transaction to see the concurrent
            // winner. A collision without a matching event must still fail.
            let existing = mysql
                .with_transaction(async |tx| {
                    tx.fetch_one::<_, _, ExistingEventRow>(
                        event_by_public_id_sql(),
                        (event_public_id.as_str(),),
                    )
                    .await
                })
                .await
                .map_err(dependency_error)?;
            receipt_response(duplicate_receipt(&existing, &source_type))
        }
        Err(error) => Err(dependency_error(error)),
    }
}

/// The duplicate receipt, using `existing.source or source_type`.
fn duplicate_receipt(existing: &ExistingEventRow, source_type: &str) -> ProjectIncomingReceipt {
    let provider = non_empty(existing.source.clone()).unwrap_or_else(|| source_type.to_string());
    ProjectIncomingReceipt::duplicate(provider, existing.id.clone())
}

/// FastAPI renders the receipt through its `JSONResponse` (status 202).
fn receipt_response(receipt: ProjectIncomingReceipt) -> Result<Response, FastApiError> {
    let body = serde_json::to_vec(&receipt)
        .map_err(|error| dependency_error_message("incoming-hook receipt serialization", &error))?;
    Ok(Response::owned_bytes(StatusCode::ACCEPTED, body).content_type("application/json"))
}

/// `_event_public_id`: `sha256(f"{hook.id}:{source_type}:{delivery_id}")[:36]`.
fn event_public_id(
    hook_id: &str,
    source_type: &str,
    headers: &IncomingHeaders<'_>,
    raw_body: &[u8],
) -> String {
    let delivery_id = first_non_empty(&[
        headers.github_delivery,
        headers.gitlab_event_uuid,
        headers.idempotency_key,
        headers.request_id,
    ])
    .unwrap_or_else(|| hex_sha256(raw_body));
    let identity = format!("{hook_id}:{source_type}:{delivery_id}");
    hex_sha256(identity.as_bytes())[..36].to_string()
}

/// `_delivery_name`: `f"{source_type}: {event_name}"[:255]`.
fn delivery_name(source_type: &str, headers: &IncomingHeaders<'_>) -> String {
    let event_name = first_non_empty(&[
        headers.github_event,
        headers.gitlab_event,
        headers.event_type,
    ])
    .unwrap_or_else(|| "event".to_string());
    format!("{source_type}: {event_name}")
        .chars()
        .take(255)
        .collect()
}

/// `_event_metadata`, serialized by SQLAlchemy's `json.dumps` default
/// (`", "`/`": "` separators, `ensure_ascii=True`, dict insertion order).
fn event_metadata(payload: &Value, raw_body: &[u8], headers: &IncomingHeaders<'_>) -> String {
    let mut document = Map::new();
    document.insert("schema_version".to_string(), json!(1));
    document.insert("collection_mode".to_string(), json!("webhook"));
    document.insert("attempt_count".to_string(), json!(INITIAL_ATTEMPT_COUNT));
    if raw_body.len() <= MAX_STORED_PAYLOAD_BYTES {
        document.insert("payload".to_string(), payload.clone());
    }
    document.insert("payload_sha256".to_string(), json!(hex_sha256(raw_body)));
    document.insert("payload_size".to_string(), json!(raw_body.len()));
    let mut stored_headers = Map::new();
    for (name, value) in [
        ("content-type", headers.content_type),
        ("x-github-event", headers.github_event),
        ("x-github-delivery", headers.github_delivery),
        ("x-gitlab-event", headers.gitlab_event),
        ("x-gitlab-event-uuid", headers.gitlab_event_uuid),
        ("idempotency-key", headers.idempotency_key),
    ] {
        if !value.is_empty() {
            stored_headers.insert(name.to_string(), json!(value));
        }
    }
    document.insert("headers".to_string(), Value::Object(stored_headers));
    python_json_value(&Value::Object(document))
}

/// `parse_incoming_body`: the source's message is the 400 detail.
fn parse_incoming_body(raw_body: &[u8], content_type: &str) -> Result<Value, String> {
    if raw_body.len() > MAX_BODY_BYTES {
        return Err("payload exceeds 1 MiB".to_string());
    }
    let text = std::str::from_utf8(raw_body)
        .map_err(|error| unicode_decode_message(raw_body, error))?
        .trim();
    if text.is_empty() {
        return Err("payload is empty".to_string());
    }
    if !content_type.to_lowercase().contains("application/json") && !text.starts_with('{') {
        return Err("event subscriptions require a JSON object payload".to_string());
    }
    let payload: Value =
        serde_json::from_str(text).map_err(|error| json_decode_message(text, &error))?;
    if !payload.is_object() {
        return Err("JSON payload must be an object".to_string());
    }
    Ok(payload)
}

/// Python's `UnicodeDecodeError` message for the first invalid UTF-8 byte.
fn unicode_decode_message(raw_body: &[u8], error: std::str::Utf8Error) -> String {
    let position = error.valid_up_to();
    let byte = raw_body.get(position).copied().unwrap_or_default();
    let reason = match error.error_len() {
        None => "unexpected end of data",
        Some(1) => "invalid start byte",
        Some(_) => "invalid continuation byte",
    };
    format!("'utf-8' codec can't decode byte 0x{byte:02x} in position {position}: {reason}")
}

/// Python's `json.JSONDecodeError` message for the corresponding syntax
/// failure. `serde_json` reports the same line/column origin; the source's
/// `(char N)` suffix is the zero-based character offset of that position.
fn json_decode_message(text: &str, error: &serde_json::Error) -> String {
    wegent_python_compat::json_decode_error::describe(text, error).to_string()
}

/// The first trimmed non-empty value, mirroring `next(... if value.strip())`.
fn first_non_empty(values: &[&str]) -> Option<String> {
    values
        .iter()
        .map(|value| value.trim())
        .find(|value| !value.is_empty())
        .map(str::to_string)
}

/// `value or fallback` for optional strings.
fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.is_empty())
}

/// MySQL duplicate-entry error (`except IntegrityError` on the unique
/// `public_id`).
fn is_duplicate_key(error: &brz_mysql::MysqlError) -> bool {
    matches!(
        error,
        brz_mysql::MysqlError::Database {
            code: Some(1062),
            ..
        }
    )
}

/// An unexpected dependency failure escapes to the application's
/// `python_exception_handler` (`{"error_code": 500, "detail": ...}`).
fn dependency_error(error: brz_mysql::MysqlError) -> FastApiError {
    dependency_error_message("incoming-hook dependency failure", &error)
}

fn dependency_error_message(context: &'static str, error: &dyn std::fmt::Display) -> FastApiError {
    tracing::error!(error = %error, "{context}");
    FastApiError::unhandled()
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, TextWriteReply, Value as Cell};

    fn headers<'a>() -> IncomingHeaders<'a> {
        IncomingHeaders {
            content_type: "application/json",
            github_event: "",
            github_delivery: "",
            gitlab_event: "Note Hook",
            gitlab_event_uuid: "4450ed8f-0e9f-4f61-942f-8a10ff03b3a4",
            idempotency_key: "",
            request_id: "",
            event_type: "",
        }
    }

    fn hook_rows(sql: &str) -> (Row, Vec<Row>) {
        let text = |s: &str| Cell::Text(s.to_owned());
        let row = if sql == "SHOW CREATE TABLE `loop_items`" {
            vec![
                ("Table", text("loop_items")),
                (
                    "Create Table",
                    text("CREATE TABLE loop_items (\n`due_at` datetime NOT NULL\n)"),
                ),
            ]
        } else if sql.contains("'incoming_hook'") {
            vec![
                ("loop_items_id", text("7")),
                ("loop_items_cloud_project_id", text("8")),
                ("loop_items_status", text("active")),
                ("loop_items_source", text("gitlab")),
                ("loop_items_created_by_user_id", Cell::I32(9)),
                (
                    "loop_items_metadata",
                    text(r#"{"collection_mode":"webhook"}"#),
                ),
            ]
        } else {
            // The replica never sees the new event, even after COMMIT.
            return (
                vec![("loop_items_id", text("")), ("loop_items_source", text(""))],
                vec![],
            );
        };
        (row.clone(), vec![row])
    }

    fn split_mysql(writer: &MysqlRows, reader: &MysqlRows) -> brz_mysql::MysqlService {
        brz_mysql::MysqlService::connect_lazy_read_write_with_options(
            &writer.url,
            &reader.url,
            Default::default(),
        )
        .unwrap()
    }

    fn receipt(response: Response) -> Value {
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        let brz_http_server::ResponseBody::Owned(body) = response.body() else {
            panic!("expected JSON receipt")
        };
        serde_json::from_slice(body).unwrap()
    }

    #[tokio::test]
    async fn committed_delivery_returns_inserted_id_before_replication() {
        let writer = MysqlRows::start_results_with_text_writes(hook_rows, |sql| {
            sql.starts_with("INSERT ")
                .then_some(TextWriteReply::Inserted)
        })
        .await;
        let reader = MysqlRows::start_results(hook_rows).await;
        let mysql = split_mysql(&writer, &reader);

        let result = receipt(receive(&mysql, "example", &headers(), b"{}").await.unwrap());
        let queries = writer.requests();
        let sql = &queries
            .iter()
            .find(|q| q.sql.starts_with("INSERT"))
            .unwrap()
            .sql;
        let event_id = sql
            .split_once("VALUES ('")
            .unwrap()
            .1
            .split_once('\'')
            .unwrap()
            .0;
        assert_eq!(
            result,
            json!({"status":"accepted","provider":"gitlab","eventId":event_id,"reason":null})
        );
        assert!(sql.contains("'incoming_event'"));
        assert!(sql.contains("'1970-01-01 00:00:01'"));
        assert!(sql.contains("now(), now()"));
        assert!(queries.iter().any(|q| q.sql == "COMMIT"));
        assert!(!queries.iter().any(|q| q.sql.starts_with("SELECT")));
        assert_eq!(reader.queries().len(), 2);
    }

    #[tokio::test]
    async fn concurrent_duplicate_returns_the_winners_receipt_from_the_writer() {
        let writer = MysqlRows::start_results_with_text_writes(
            |sql| {
                if sql.contains("WHERE loop_items.public_id") && sql.contains("'incoming_event'") {
                    let row = vec![
                        ("loop_items_id", Cell::Text("42".into())),
                        ("loop_items_source", Cell::Text("stored".into())),
                    ];
                    return (row.clone(), vec![row]);
                }
                hook_rows(sql)
            },
            |sql| {
                sql.starts_with("INSERT ")
                    .then_some(TextWriteReply::DuplicateKey)
            },
        )
        .await;
        let reader = MysqlRows::start_results(hook_rows).await;
        let mysql = split_mysql(&writer, &reader);

        let result = receipt(receive(&mysql, "example", &headers(), b"{}").await.unwrap());
        assert_eq!(
            result,
            json!({"status":"duplicate","provider":"stored","eventId":"42","reason":null})
        );
        let queries = writer.requests();
        let rollback = queries.iter().position(|q| q.sql == "ROLLBACK").unwrap();
        let lookup = queries
            .iter()
            .position(|q| q.sql.starts_with("SELECT"))
            .unwrap();
        assert!(rollback < lookup, "resolve the winner only after rollback");
        assert_eq!(
            queries
                .iter()
                .filter(|q| q.sql.starts_with("SELECT"))
                .count(),
            1
        );
        assert_eq!(reader.queries().len(), 2);
    }

    #[tokio::test]
    async fn rejected_writes_and_unrelated_duplicate_keys_do_not_issue_receipts() {
        for failure in ["INSERT ", "COMMIT", "unrelated key"] {
            let writer = MysqlRows::start_results_with_text_writes(hook_rows, move |sql| {
                if sql.starts_with(failure) {
                    Some(TextWriteReply::Rejected)
                } else if sql.starts_with("INSERT ") {
                    Some(if failure == "unrelated key" {
                        TextWriteReply::DuplicateKey
                    } else {
                        TextWriteReply::Inserted
                    })
                } else {
                    None
                }
            })
            .await;
            let error = receive(&writer.mysql, "example", &headers(), b"{}")
                .await
                .err()
                .unwrap();
            assert_eq!(
                error.status(),
                StatusCode::INTERNAL_SERVER_ERROR,
                "{failure}"
            );
        }
    }

    #[test]
    fn recorded_identity_matches_the_inserted_public_id() {
        // The recorded INSERT's public_id for the Note Hook delivery.
        assert_eq!(
            event_public_id("7651984495514873872", "gitlab", &headers(), b"{}"),
            "043c5b6e1ce83ca020c20e014453cfd6e544"
        );
    }

    #[test]
    fn delivery_name_keeps_the_source_prefix_and_header() {
        assert_eq!(delivery_name("gitlab", &headers()), "gitlab: Note Hook");
    }

    #[test]
    fn delivery_id_falls_back_to_the_body_digest() {
        let empty = IncomingHeaders {
            content_type: "",
            github_event: "",
            github_delivery: "",
            gitlab_event: "",
            gitlab_event_uuid: "",
            idempotency_key: "",
            request_id: "",
            event_type: "",
        };
        assert_eq!(event_public_id("1", "gitlab", &empty, b"payload"), {
            let digest = hex_sha256(b"payload");
            let identity = format!("1:gitlab:{digest}");
            hex_sha256(identity.as_bytes())[..36].to_string()
        });
    }

    #[test]
    fn body_size_and_shape_errors_match_the_source_messages() {
        assert_eq!(
            parse_incoming_body(&vec![b'a'; MAX_BODY_BYTES + 1], "application/json"),
            Err("payload exceeds 1 MiB".to_string())
        );
        assert_eq!(
            parse_incoming_body(b"   ", "application/json"),
            Err("payload is empty".to_string())
        );
        assert_eq!(
            parse_incoming_body(b"[]", "text/plain"),
            Err("event subscriptions require a JSON object payload".to_string())
        );
        assert_eq!(
            parse_incoming_body(b"[]", "application/json"),
            Err("JSON payload must be an object".to_string())
        );
    }

    #[test]
    fn invalid_json_uses_python_style_messages() {
        assert_eq!(
            parse_incoming_body(b"not json", "application/json"),
            Err("Expecting value: line 1 column 1 (char 0)".to_string())
        );
        assert_eq!(
            parse_incoming_body(b"{", "application/json"),
            Err(
                "Expecting property name enclosed in double quotes: line 1 column 2 (char 1)"
                    .to_string()
            )
        );
        assert_eq!(
            parse_incoming_body(br#"{"a": 1"#, "application/json"),
            Err("Expecting ',' delimiter: line 1 column 8 (char 7)".to_string())
        );
        assert_eq!(
            parse_incoming_body(br#"{"a": 1} {}"#, "application/json"),
            Err("Extra data: line 1 column 10 (char 9)".to_string())
        );
    }

    #[test]
    fn str_non_json_content_type_still_parses_a_json_body() {
        assert!(parse_incoming_body(br#"{"a": 1}"#, "text/plain").is_ok());
    }

    #[test]
    fn metadata_renders_like_python_json_dumps() {
        let payload: Value = serde_json::from_str(r#"{"b": 1, "a": "严"}"#).unwrap();
        let rendered = event_metadata(&payload, r#"{"b": 1, "a": "严"}"#.as_bytes(), &headers());
        let expected_prefix = concat!(
            r#"{"schema_version": 1, "collection_mode": "webhook", "attempt_count": 0, "payload": {"b": 1, "a": ""#,
            "\\u4e25",
            r#""}"#,
        );
        assert!(rendered.starts_with(expected_prefix), "{rendered}");
        assert!(rendered.contains(r#""payload_size": 20"#));
        assert!(rendered.ends_with(
            r#""headers": {"content-type": "application/json", "x-gitlab-event": "Note Hook", "x-gitlab-event-uuid": "4450ed8f-0e9f-4f61-942f-8a10ff03b3a4"}}"#
        ));
    }

    #[test]
    fn large_payloads_omit_the_stored_document() {
        let payload = json!({"a": 1});
        let raw_body = vec![b'a'; MAX_STORED_PAYLOAD_BYTES + 1];
        let rendered = event_metadata(&payload, &raw_body, &headers());
        assert!(!rendered.starts_with(
            r#"{"schema_version": 1, "collection_mode": "webhook", "attempt_count": 0, "payload""#
        ));
        assert!(rendered.contains("\"payload_sha256\""));
    }

    #[test]
    fn numeric_ids_stay_positive_and_in_range() {
        for _ in 0..64 {
            let value: u64 = numeric_id().parse().unwrap();
            assert!((1..=9_000_000_000_000_000_000).contains(&value));
        }
    }

    #[test]
    fn lookup_queries_keep_the_source_filters() {
        assert!(hook_lookup_sql().contains("loop_items.resource_type IN ('incoming_hook')"));
        assert!(
            hook_lookup_sql().contains(
                "loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')"
            )
        );
        assert!(!event_by_public_id_sql().contains("deleted_at IS NULL"));
    }
}
