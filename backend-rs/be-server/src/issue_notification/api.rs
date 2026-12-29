// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{Notification, deliver, project};
use crate::config::AuthConfig;
use crate::http_compat::FastApiError as Error;
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlResult, MysqlRow, MysqlTransaction};
use brz_redis::RedisService;
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as q,
    transaction_outcome::{Completion, run},
};
use wegent_identity::{
    auth::{TransactionSessionUser, session_auth_error, session_user_in_transaction},
    flexible_auth::{TransactionFlexibleUser, flexible_user_in_transaction},
};
use wegent_notification_inbox::NOTIFICATION_COLUMNS;

fn invalid(message: &str) -> Error {
    Error::detail(StatusCode::UNPROCESSABLE_ENTITY, message.to_owned())
}

fn destination(raw: &str) -> Result<String, Error> {
    let bad = || invalid("Unsupported Wework destination");
    if raw.len() > 2048
        || raw.trim() != raw
        || raw.contains(['?', '#'])
        || raw.chars().any(char::is_control)
    {
        return Err(bad());
    }
    let (scheme, path) = raw.split_once("://").ok_or_else(bad)?;
    if !scheme.eq_ignore_ascii_case("wework") {
        return Err(bad());
    }
    if matches!(path, "boards" | "boards/") {
        return Ok("wework://boards".into());
    }
    let (host, rest) = path.split_once('/').ok_or_else(bad)?;
    let mut parts = Vec::new();
    for part in rest.split('/') {
        let mut bytes = part.bytes();
        let mut decoded = Vec::new();
        while let Some(b) = bytes.next() {
            if b == b'%' {
                let mut digit = || {
                    bytes
                        .next()
                        .and_then(|c| (c as char).to_digit(16))
                        .ok_or_else(bad)
                };
                decoded.push((digit()? * 16 + digit()?) as u8);
            } else {
                decoded.push(b)
            }
        }
        let s = String::from_utf8(decoded).map_err(|_| bad())?;
        if matches!(s.as_str(), "" | "." | "..")
            || s.chars().count() > 128
            || s.chars().any(char::is_control)
        {
            return Err(bad());
        }
        parts.push(s);
    }
    let valid = match host {
        "tasks" => parts.len() == 2,
        "boards" => {
            !parts[0].starts_with('0')
                && parts[0].bytes().all(|x| x.is_ascii_digit())
                && (parts.len() == 1
                    || parts.len() == 3 && parts[1] == "issues"
                    || parts.len() == 5 && parts[1] == "issues" && parts[3] == "comments")
        }
        _ => false,
    };
    valid.then(|| raw.into()).ok_or_else(bad)
}

fn stamp(t: NaiveDateTime) -> String {
    t.format(if t.and_utc().timestamp_subsec_micros() == 0 {
        "%Y-%m-%dT%H:%M:%S+00:00"
    } else {
        "%Y-%m-%dT%H:%M:%S%.6f+00:00"
    })
    .to_string()
}

fn view(row: &MysqlRow) -> MysqlResult<Value> {
    // The lookup uses ORM labels while refresh returns the same projection without labels.
    let read: i8 = row.get_at(9)?;
    let url: String = row.get_at(6)?;
    Ok(
        json!({"id":row.get_at::<String>(0)?,"kind":row.get_at::<String>(3)?,"title":row.get_at::<String>(4)?,"body":row.get_at::<String>(5)?,
 "url":(!url.is_empty()).then_some(url),"payload":row.get_at::<Json<Value>>(7)?.0,
 "created_at":stamp(row.get_at(8)?),"read_at":if read!=0{Some(stamp(row.get_at(10)?))}else{None}}),
    )
}

async fn refresh(mut mysql: impl brz_mysql::MysqlExecutor, id: &str) -> Result<Value, Error> {
    let cols = NOTIFICATION_COLUMNS
        .split(", ")
        .map(|c| c.split_once(" AS ").unwrap().0)
        .collect::<Vec<_>>()
        .join(", ");
    let row: Option<MysqlRow> = mysql
        .fetch_optional(
            format!(
                "SELECT {cols} FROM wework_notifications WHERE wework_notifications.id = {}",
                q(id)
            ),
            (),
        )
        .await
        .map_err(|_| Error::internal())?;
    view(&row.ok_or_else(Error::internal)?).map_err(|_| Error::internal())
}

fn mark_all_read_sql(user_id: i32, now: NaiveDateTime) -> String {
    format!(
        "UPDATE wework_notifications SET is_read=1, read_status_changed_at='{}' WHERE wework_notifications.user_id = {user_id} AND wework_notifications.is_read IS false",
        now.format("%Y-%m-%d %H:%M:%S%.6f")
    )
}

#[brz_http_server::post("/api/v1/wework-notifications/read-all")]
async fn mark_all_read(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: TransactionSessionUser,
) -> Result<Response, Error> {
    run(
        mysql,
        async |tx| {
            let actor = session_user_in_transaction(tx, &user.user_name)
                .await
                .map_err(session_auth_error)?;
            let now = Utc::now();
            tx.execute(mark_all_read_sql(actor.id, now.naive_utc()), ())
                .await
                .map_err(|_| Error::internal())?;
            Ok(Completion::Commit(()))
        },
        Error::internal,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

#[test]
fn read_all_only_updates_the_callers_unread_rows() {
    let now = chrono::DateTime::from_timestamp_micros(123456).unwrap();
    assert_eq!(
        mark_all_read_sql(42, now.naive_utc()),
        "UPDATE wework_notifications SET is_read=1, read_status_changed_at='1970-01-01 00:00:00.123456' WHERE wework_notifications.user_id = 42 AND wework_notifications.is_read IS false"
    );
}

#[brz_http_server::post("/api/v1/wework-notifications/:notification_id/read")]
async fn mark_read(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: TransactionSessionUser,
    notification_id: &str,
) -> Result<Value, Error> {
    run(
        mysql,
        async |tx| {
            let actor = session_user_in_transaction(tx, &user.user_name)
                .await
                .map_err(session_auth_error)?;
            let id = q(notification_id);
            let sql = format!(
                "SELECT {NOTIFICATION_COLUMNS} FROM wework_notifications \
                WHERE wework_notifications.id = {id} AND wework_notifications.user_id = {} LIMIT 1",
                actor.id
            );
            let row: Option<MysqlRow> = tx
                .fetch_optional(sql, ())
                .await
                .map_err(|_| Error::internal())?;
            let row =
                row.ok_or_else(|| Error::detail(StatusCode::NOT_FOUND, "Notification not found"))?;
            if row.get_at::<i8>(9).map_err(|_| Error::internal())? != 0 {
                return Ok(Completion::Rollback(
                    view(&row).map_err(|_| Error::internal())?,
                ));
            }
            let now = Utc::now().format("%Y-%m-%d %H:%M:%S%.6f").to_string();
            let sql = format!(
                "UPDATE wework_notifications SET is_read=1, read_status_changed_at='{now}' \
                WHERE wework_notifications.id = {id} AND wework_notifications.is_read IS false"
            );
            tx.execute(sql, ()).await.map_err(|_| Error::internal())?;
            Ok(Completion::Commit(refresh(tx, notification_id).await?))
        },
        Error::internal,
    )
    .await
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    title: String,
    body: String,
    url: Option<String>,
    item_id: Option<String>,
    #[serde(default, deserialize_with = "project_id")]
    project_id: Option<i64>,
    recipient_user_id: Option<i32>,
}

// Desktop clients send decimal strings for project IDs outside JS's safe integer range.
fn project_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    let value = <Option<Value> as serde::Deserialize>::deserialize(d)?;
    value
        .map(|id| {
            wegent_project_coordination::project_authority::integer(&id)
                .ok_or_else(|| serde::de::Error::custom("Invalid project_id"))
        })
        .transpose()
}

impl Create {
    fn parse(value: Value) -> Result<Self, Error> {
        let Some(fields) = value.as_object() else {
            return Err(Error::request_validation(json!([{
                "loc":["body"], "type":"model_attributes_type",
                "msg":"Input should be a valid dictionary or object to extract fields from",
                "input":value
            }])));
        };
        let mut errors = Vec::new();
        for (key, optional, limit) in [
            ("item_id", true, 128),
            ("title", false, 256),
            ("body", false, 10000),
        ] {
            let loc = ["body", key];
            match fields.get(key) {
                None | Some(Value::Null) if optional => {}
                None => errors.push(json!({"type":"missing", "loc":loc, "msg":"Field required", "input":value})),
                Some(Value::String(input)) => {
                    let len = input.trim().chars().count();
                    if len == 0 {
                        errors.push(json!({"type":"string_too_short","loc":loc,"msg":"String should have at least 1 character","input":input,"ctx":{"min_length":1}}));
                    } else if len > limit {
                        errors.push(json!({"type":"string_too_long","loc":loc,"msg":format!("String should have at most {limit} characters"),"input":input,"ctx":{"max_length":limit}}));
                    }
                }
                Some(input) => errors.push(json!({"type":"string_type", "loc":loc, "msg":"Input should be a valid string", "input":input})),
            }
        }
        if !errors.is_empty() {
            return Err(Error::request_validation(errors));
        }
        let mut v: Self = serde_json::from_value(value).map_err(|e| invalid(&e.to_string()))?;
        v.title = v.title.trim().to_owned();
        v.body = v.body.trim().to_owned();
        v.item_id = v.item_id.map(|s| s.trim().to_owned());
        if v.project_id.is_some_and(|i| i <= 0) || v.recipient_user_id.is_some_and(|i| i <= 0) {
            return Err(invalid("Invalid notification"));
        }
        if v.item_id.is_some() && v.project_id.is_none() {
            return Err(invalid("An Issue source requires a project_id"));
        }
        v.url = v.url.as_deref().map(destination).transpose()?;
        Ok(v)
    }
}

#[brz_http_server::post("/api/v1/wework-notifications")]
async fn create(
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    #[auth] user: TransactionFlexibleUser,
    body: Value,
) -> Result<Response, Error> {
    let value = send(
        http,
        mysql,
        redis.as_ref(),
        auth_config,
        socketio_redis.as_ref(),
        Sender::Http(user),
        body,
    )
    .await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&value).map_err(|_| Error::internal())?,
    )
    .content_type("application/json"))
}
pub(crate) enum Sender<'a> {
    Http(TransactionFlexibleUser),
    Board(&'a crate::auth::UserRow),
}
pub(crate) async fn send(
    http: brz_http::RequestHttp<'_>,
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    socketio_redis: Option<&RedisService>,
    user: Sender<'_>,
    body: Value,
) -> Result<Value, Error> {
    let (notice, stored) = run(
        mysql,
        async move |tx| {
            let session;
            let actor = match user {
                Sender::Board(row) => row,
                Sender::Http(user) => {
                    session = flexible_user_in_transaction(tx, user)
                        .await
                        .map_err(session_auth_error)?;
                    &session
                }
            };
            let args = Create::parse(body)?;
            let recipient = args.recipient_user_id.unwrap_or(actor.id);
            let (payload, prefs) = if let Some(project) = args.project_id {
                project::validate(
                    tx,
                    actor.id,
                    recipient,
                    project,
                    args.item_id.as_deref(),
                    &http,
                    &auth_config.jwt_key,
                )
                .await?
            } else if actor.id != recipient {
                return Err(Error::detail(
                    StatusCode::FORBIDDEN,
                    "Notifying another user requires a shared project",
                ));
            } else {
                (json!({}), actor.preferences.clone())
            };
            let created = Utc::now().naive_utc();
            let id = wegent_project_notifications::uuid();
            let mut pending = wegent_project_notifications::prepare_with_id(
                id,
                recipient.into(),
                "message",
                &args.title,
                &args.body,
                payload,
                Some(&prefs),
            );
            if let Some(url) = args.url {
                pending.set_destination(url)
            }
            let notice = Notification {
                pending,
                actor: actor.id,
                created,
            };
            notice.flush(tx).await.map_err(|_| Error::internal())?;
            let stored = if notice.pending.stored() {
                Some(refresh(tx, notice.pending.id()).await?)
            } else {
                None
            };
            Ok(Completion::Commit((notice, stored)))
        },
        Error::internal,
    )
    .await?;
    let value = stored.unwrap_or_else(|| {
        let mut value = notice.pending.fields().clone();
        value.as_object_mut().unwrap().remove("user_id");
        value["created_at"] = json!(stamp(notice.created));
        value["read_at"] = Value::Null;
        if value["url"] == "" {
            value["url"] = Value::Null
        }
        value
    });
    deliver(mysql, redis, socketio_redis, vec![notice]);
    Ok(value)
}

#[test]
fn destinations_and_message_constraints() {
    assert_eq!(destination("wework://boards/").unwrap(), "wework://boards");
    for ok in [
        "wework://tasks/team/a",
        "wework://boards/7/issues/a%20b/comments/1",
    ] {
        assert!(destination(ok).is_ok())
    }
    for bad in [
        "https://boards/1",
        "wework://tasks/a/%2e%2e",
        "wework://boards/0",
        "wework://boards/1?cmd=x",
        "wework://tasks/a/%ff",
    ] {
        assert!(destination(bad).is_err())
    }
    assert!(Create::parse(json!({"title":"a","body":"b","item_id":"i"})).is_err());
    assert!(Create::parse(json!({"title":" a ","body":" b "})).is_ok());
}

#[test]
fn notification_project_ids_preserve_decimal_precision() {
    let parse = |id: Value| Create::parse(json!({"title":"notice","body":"text","project_id":id}));
    for id in [json!("4235952492900831746"), json!(4235952492900831746_i64)] {
        assert_eq!(parse(id).unwrap().project_id, Some(4235952492900831746));
    }
    assert_eq!(parse(Value::Null).unwrap().project_id, None);
    for id in [
        json!("0"),
        json!("-1"),
        json!("9223372036854775808"),
        json!(1.5),
        json!(true),
    ] {
        assert!(parse(id).is_err());
    }
}

#[test]
fn notification_message_validation_reports_typed_errors() {
    let error = Create::parse(json!({"title":"notice","body":null}))
        .err()
        .unwrap();
    assert_eq!(
        error.body_json(),
        json!({"error_code":422,"detail":"Request parameter validation failed","errors":[{"loc":["body","body"],"type":"string_type","msg":"Input should be a valid string","input":null}]})
    );
    let error = Create::parse(json!({"title":" "}))
        .err()
        .unwrap()
        .body_json();
    assert_eq!(error["errors"][0]["type"], "string_too_short");
    assert_eq!(error["errors"][1]["type"], "missing");
}
