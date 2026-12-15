// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/wework-notifications` — the Wework inbox list.
//!
//! Mirrors `app.api.endpoints.wework_notifications.list_notifications`
//! (router prefix `/v1/wework-notifications`, mounted under the app prefix
//! `/api`): authenticate the bearer token, apply the optional `category` kind
//! filter, load the user's notification rows ordered by `created_at DESC, id
//! DESC` with `LIMIT offset, limit + 1`, count the unread rows, and render
//! `InboxView` (`items`, `unread_count`, `next_offset`).
//!
//! Source authentication is `Depends(get_current_user)` — the same OAuth2
//! Bearer JWT path used by the other user-scoped endpoints.
use brz_mysql::{FromMysqlRow, Json};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use serde_json::json;

use brz_mysql::MysqlService;
use wegent_http_compat::FastApiError;

/// FastAPI `Query(default=50, ge=1, le=100)` default for `limit`.
const DEFAULT_LIMIT: i64 = 50;
/// FastAPI `Query(default=0, ge=0)` default for `offset`.
const DEFAULT_OFFSET: i64 = 0;

/// The source `category: Literal["collaboration", "general"] | None` query
/// filter. `None` applies no kind predicate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Category {
    Collaboration,
    General,
}

const COLLABORATION_KINDS: [&str; 5] = [
    "'assignment'",
    "'mention'",
    "'execution'",
    "'issue_dispatch_assignment'",
    "'issue_shared'",
];

impl Category {
    /// FastAPI `Literal` coercion: an absent value stays `None`, a value inside
    /// the literal set maps to its variant, and anything else is a 422
    /// `literal_error`.
    fn parse(value: Option<&str>) -> Result<Option<Self>, FastApiError> {
        match value {
            None => Ok(None),
            Some("collaboration") => Ok(Some(Self::Collaboration)),
            Some("general") => Ok(Some(Self::General)),
            Some(other) => Err(FastApiError::validation(json!([
                {
                    "type": "literal_error",
                    "loc": ["query", "category"],
                    "msg": "Input should be 'collaboration' or 'general'",
                    "input": other,
                    "ctx": {"expected": "'collaboration' or 'general'"},
                }
            ]))),
        }
    }

    fn predicate(self) -> String {
        let operator = match self {
            Self::Collaboration => "IN",
            Self::General => "NOT IN",
        };
        format!(
            " AND wework_notifications.kind {operator} ({})",
            COLLABORATION_KINDS.join(", ")
        )
    }
}

/// Query parameters (`offset >= 0` default 0, `limit >= 1` and `<= 100`
/// default 50, `category` one of `collaboration`/`general` or absent). FastAPI
/// renders validation failures as 422 before the handler body runs.
#[derive(Debug, Default, Deserialize)]
pub struct InboxQuery {
    pub offset: Option<i64>,
    pub limit: Option<i64>,
    pub category: Option<String>,
}

/// FastAPI-style 422 validation error body (`Query(...)` constraints).
fn validation_error(field: &str, kind: &str, message: &str) -> FastApiError {
    let detail = json!([
        {
            "type": kind,
            "loc": ["query", field],
            "msg": message,
            "input": brz_json::JsonNull,
        }
    ]);
    FastApiError::validation(detail)
}

/// The effective query contract after FastAPI-compatible validation.
#[derive(Debug, PartialEq, Eq)]
struct InboxParams {
    offset: i64,
    limit: i64,
    category: Option<Category>,
}

impl InboxQuery {
    /// Validate the FastAPI query contract: `offset >= 0`,
    /// `1 <= limit <= 100`, and `category` inside its literal set. Returns the
    /// effective [`InboxParams`].
    fn validated(&self) -> Result<InboxParams, FastApiError> {
        let offset = match self.offset {
            None => DEFAULT_OFFSET,
            Some(offset) if offset >= 0 => offset,
            Some(_) => {
                return Err(validation_error(
                    "offset",
                    "greater_than_equal",
                    "Input should be greater than or equal to 0",
                ));
            }
        };
        let limit = match self.limit {
            None => DEFAULT_LIMIT,
            Some(limit) if (1..=100).contains(&limit) => limit,
            Some(limit) if limit < 1 => {
                return Err(validation_error(
                    "limit",
                    "greater_than_equal",
                    "Input should be greater than or equal to 1",
                ));
            }
            Some(_) => {
                return Err(validation_error(
                    "limit",
                    "less_than_equal",
                    "Input should be less than or equal to 100",
                ));
            }
        };
        let category = Category::parse(self.category.as_deref())?;
        Ok(InboxParams {
            offset,
            limit,
            category,
        })
    }
}

/// `wework_notifications` row, selected with the full labeled source column
/// list (`wework_notifications.<column> AS wework_notifications_<column>`)
/// so the prepared statement matches the recorded exchange for replay. Only
/// the response fields are consumed; the rest carry `#[allow(dead_code)]`.
#[derive(Debug, FromMysqlRow)]
struct NotificationRow {
    #[mysql(rename = "wework_notifications_id")]
    id: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "wework_notifications_user_id")]
    user_id: i32,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "wework_notifications_actor_user_id")]
    actor_user_id: i32,
    #[mysql(rename = "wework_notifications_kind")]
    kind: String,
    #[mysql(rename = "wework_notifications_title")]
    title: String,
    #[mysql(rename = "wework_notifications_body")]
    body: String,
    #[mysql(rename = "wework_notifications_url")]
    url: String,
    #[mysql(rename = "wework_notifications_payload")]
    payload: Json<brz_json::OpaqueJson>,
    #[mysql(rename = "wework_notifications_created_at")]
    created_at: NaiveDateTime,
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "wework_notifications_is_read")]
    is_read: i8,
    #[mysql(rename = "wework_notifications_read_status_changed_at")]
    read_status_changed_at: NaiveDateTime,
}

/// Number of unread entries matching the requested inbox scope.
#[derive(Debug, FromMysqlRow)]
struct UnreadCountRow {
    count_1: i64,
}

/// The source `WeworkNotification` column projection, labeled like
/// SQLAlchemy's query rendering (`<table>_<column>`).
pub const NOTIFICATION_COLUMNS: &str = "wework_notifications.id AS wework_notifications_id, \
     wework_notifications.user_id AS wework_notifications_user_id, \
     wework_notifications.actor_user_id AS wework_notifications_actor_user_id, \
     wework_notifications.kind AS wework_notifications_kind, \
     wework_notifications.title AS wework_notifications_title, \
     wework_notifications.body AS wework_notifications_body, \
     wework_notifications.url AS wework_notifications_url, \
     wework_notifications.payload AS wework_notifications_payload, \
     wework_notifications.created_at AS wework_notifications_created_at, \
     wework_notifications.is_read AS wework_notifications_is_read, \
     wework_notifications.read_status_changed_at AS wework_notifications_read_status_changed_at";

/// `NotificationView` serialized timestamp: the source
/// `field_serializer("created_at", "read_at")` renders
/// `value.replace(tzinfo=timezone.utc).isoformat()` for a naive datetime,
/// producing `YYYY-MM-DDTHH:MM:SS+00:00` (microseconds appended only when
/// non-zero).
fn pydantic_timestamp(value: NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_nanos() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.f+00:00").to_string()
    }
}

/// `NotificationView.serialize_destination`: `value or None` — an empty
/// string renders as JSON `null`.
fn serialize_url(url: &str) -> Option<String> {
    (!url.is_empty()).then(|| url.to_owned())
}

#[derive(Serialize)]
struct NotificationView {
    id: String,
    kind: String,
    title: String,
    body: String,
    url: Option<String>,
    // Notification kinds own their payload schemas; preserve their JSON verbatim.
    payload: brz_json::RawJson,
    created_at: String,
    read_at: Option<String>,
}

#[derive(Serialize)]
struct InboxView {
    items: Vec<NotificationView>,
    unread_count: i64,
    next_offset: Option<i64>,
}

fn notification_view(row: &NotificationRow) -> NotificationView {
    NotificationView {
        id: row.id.clone(),
        kind: row.kind.clone(),
        title: row.title.clone(),
        body: row.body.clone(),
        url: serialize_url(&row.url),
        payload: brz_json::to_raw_value(&row.payload.0).expect("JSON value serializes"),
        created_at: pydantic_timestamp(row.created_at),
        read_at: (row.is_read != 0).then(|| pydantic_timestamp(row.read_status_changed_at)),
    }
}

fn inbox_view(
    items: Vec<NotificationView>,
    unread_count: i64,
    next_offset: Option<i64>,
) -> InboxView {
    InboxView {
        items,
        unread_count,
        next_offset,
    }
}

/// The list query rendered by the source
/// `db.query(WeworkNotification).filter(user_id == user.id)` chain plus the
/// optional `category` kind filter, ordered by `created_at DESC, id DESC` and
/// limited to `limit + 1`.
///
/// SQLAlchemy renders the labeled projection with inline literals for
/// offset/limit. Replay matches the text form; the user id, offset, and limit
/// are authenticated integers, so inlining is injection-safe.
fn list_sql(user_id: i64, offset: i64, limit_plus_one: i64, category: Option<Category>) -> String {
    if category == Some(Category::Collaboration) {
        return collaboration_list_sql(user_id, offset, limit_plus_one);
    }
    let kind = category.map(Category::predicate).unwrap_or_default();
    format!(
        "SELECT {NOTIFICATION_COLUMNS} \nFROM wework_notifications \n\
         WHERE wework_notifications.user_id = {user_id}{kind} \
         ORDER BY wework_notifications.created_at DESC, \
         wework_notifications.id DESC \n LIMIT {offset}, {limit_plus_one}",
    )
}

/// The global page cannot include a row beyond the first offset + limit
/// entries of any kind. Select keys first so only the final page needs payloads.
fn collaboration_list_sql(user_id: i64, offset: i64, limit_plus_one: i64) -> String {
    let candidate_limit = offset.saturating_add(limit_plus_one);
    let candidates = COLLABORATION_KINDS
        .iter()
        .map(|kind| {
            format!(
                "(SELECT id, created_at FROM wework_notifications \
                 WHERE user_id = {user_id} AND kind = {kind} \
                 ORDER BY created_at DESC, id DESC LIMIT {candidate_limit})"
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    format!(
        "SELECT {NOTIFICATION_COLUMNS} FROM (\
         SELECT id, created_at FROM ({candidates}) AS candidates \
         ORDER BY created_at DESC, id DESC LIMIT {offset}, {limit_plus_one}         ) AS page JOIN wework_notifications ON wework_notifications.id = page.id \
         ORDER BY page.created_at DESC, page.id DESC"
    )
}

/// Count unread entries directly using the inbox index.
fn unread_count_sql(user_id: i64, category: Option<Category>) -> String {
    let kind = category.map(Category::predicate).unwrap_or_default();
    format!(
        "SELECT count(*) AS count_1 FROM wework_notifications \
         WHERE wework_notifications.user_id = {user_id}{kind} \
         AND wework_notifications.is_read = FALSE",
    )
}

/// GET /api/v1/wework-notifications: the wework-inbox free function, injecting
/// the process-lifetime application state.
#[brz_http_server::get("/api/v1/wework-notifications")]
async fn list_notifications(
    #[inject(state)] mysql: &MysqlService,
    #[auth] user: wegent_identity::auth::SessionUser,
    query: brz_http_server::Query<InboxQuery>,
) -> Result<InboxView, FastApiError> {
    inbox(mysql, i64::from(user.id), &query).await
}

/// Handler body for `GET /api/v1/wework-notifications`.
async fn inbox(
    mysql: &MysqlService,
    user_id: i64,
    query: &InboxQuery,
) -> Result<InboxView, FastApiError> {
    let params = query.validated()?;
    let InboxParams {
        offset,
        limit,
        category,
    } = params;
    let limit_plus_one = limit + 1;

    let rows: Vec<NotificationRow> = match mysql
        .fetch_all(&list_sql(user_id, offset, limit_plus_one, category), ())
        .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::error!(%error, "wework_notifications list database failure");
            return Err(FastApiError::internal());
        }
    };

    let has_more = rows.len() as i64 > limit;
    let items: Vec<NotificationView> = rows
        .iter()
        .take(limit as usize)
        .map(notification_view)
        .collect();

    // Only a complete first page covers the entire authenticated category.
    let unread_count = if offset == 0 && !has_more {
        rows.iter().filter(|row| row.is_read == 0).count() as i64
    } else {
        let unread_row: Option<UnreadCountRow> = mysql
            .fetch_optional(&unread_count_sql(user_id, category), ())
            .await
            .map_err(|error| {
                tracing::error!(%error, "wework_notifications unread-count database failure");
                FastApiError::internal()
            })?;
        unread_row.map(|row| row.count_1).unwrap_or(0)
    };

    let next_offset = if has_more { Some(offset + limit) } else { None };

    Ok(inbox_view(items, unread_count, next_offset))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    /// The exact labeled column list captured in the source recordings, copied
    /// literally so an accidental change to `NOTIFICATION_COLUMNS` fails these
    /// tests.
    const RECORDED_COLUMNS: &str = "wework_notifications.id AS wework_notifications_id, wework_notifications.user_id AS wework_notifications_user_id, wework_notifications.actor_user_id AS wework_notifications_actor_user_id, wework_notifications.kind AS wework_notifications_kind, wework_notifications.title AS wework_notifications_title, wework_notifications.body AS wework_notifications_body, wework_notifications.url AS wework_notifications_url, wework_notifications.payload AS wework_notifications_payload, wework_notifications.created_at AS wework_notifications_created_at, wework_notifications.is_read AS wework_notifications_is_read, wework_notifications.read_status_changed_at AS wework_notifications_read_status_changed_at";

    #[test]
    fn notification_columns_match_recorded_text() {
        assert_eq!(NOTIFICATION_COLUMNS, RECORDED_COLUMNS);
    }

    #[test]
    fn inbox_query_defaults_when_absent() {
        let query = InboxQuery::default();
        assert_eq!(
            query.validated().unwrap(),
            InboxParams {
                offset: 0,
                limit: 50,
                category: None,
            }
        );
    }

    #[test]
    fn inbox_query_accepts_explicit_values() {
        let query = InboxQuery {
            offset: Some(10),
            limit: Some(25),
            category: Some("collaboration".to_string()),
        };
        assert_eq!(
            query.validated().unwrap(),
            InboxParams {
                offset: 10,
                limit: 25,
                category: Some(Category::Collaboration),
            }
        );
    }

    #[test]
    fn inbox_query_accepts_general_category() {
        let query = InboxQuery {
            offset: None,
            limit: None,
            category: Some("general".to_string()),
        };
        assert_eq!(query.validated().unwrap().category, Some(Category::General));
    }

    #[test]
    fn inbox_query_rejects_negative_offset() {
        let query = InboxQuery {
            offset: Some(-1),
            limit: None,
            category: None,
        };
        assert!(query.validated().is_err());
    }

    #[test]
    fn inbox_query_rejects_zero_limit() {
        let query = InboxQuery {
            offset: None,
            limit: Some(0),
            category: None,
        };
        assert!(query.validated().is_err());
    }

    #[test]
    fn inbox_query_rejects_limit_over_100() {
        let query = InboxQuery {
            offset: None,
            limit: Some(101),
            category: None,
        };
        assert!(query.validated().is_err());
    }

    #[test]
    fn inbox_query_rejects_unknown_category() {
        let query = InboxQuery {
            offset: None,
            limit: None,
            category: Some("other".to_string()),
        };
        assert!(query.validated().is_err());
    }

    #[test]
    fn list_sql_without_category_matches_recorded() {
        let expected = format!(
            "SELECT {RECORDED_COLUMNS} \nFROM wework_notifications \nWHERE wework_notifications.user_id = 151 ORDER BY wework_notifications.created_at DESC, wework_notifications.id DESC \n LIMIT 0, 51"
        );
        assert_eq!(list_sql(151, 0, 51, None), expected);
    }

    #[test]
    fn list_sql_collaboration_limits_each_kind_before_paging() {
        let sql = list_sql(151, 10, 51, Some(Category::Collaboration));
        for kind in COLLABORATION_KINDS {
            assert!(sql.contains(&format!(
                "WHERE user_id = 151 AND kind = {kind} ORDER BY created_at DESC, id DESC LIMIT 61)"
            )));
        }
        assert_eq!(sql.matches(" UNION ALL ").count(), 4);
        assert!(sql.contains("LIMIT 10, 51"));
        assert!(sql.ends_with("ORDER BY page.created_at DESC, page.id DESC"));
    }

    #[test]
    fn list_sql_general_uses_inbox_category() {
        let expected = format!(
            "SELECT {RECORDED_COLUMNS} \nFROM wework_notifications \nWHERE wework_notifications.user_id = 151 AND wework_notifications.kind NOT IN ('assignment', 'mention', 'execution', 'issue_dispatch_assignment', 'issue_shared') ORDER BY wework_notifications.created_at DESC, wework_notifications.id DESC \n LIMIT 0, 51"
        );
        assert_eq!(list_sql(151, 0, 51, Some(Category::General)), expected);
    }

    #[test]
    fn unread_count_sql_without_category_uses_read_state() {
        let expected = "SELECT count(*) AS count_1 FROM wework_notifications WHERE wework_notifications.user_id = 151 AND wework_notifications.is_read = FALSE";
        assert_eq!(unread_count_sql(151, None), expected);
    }

    #[test]
    fn unread_count_sql_collaboration_uses_both_predicates() {
        let expected = "SELECT count(*) AS count_1 FROM wework_notifications WHERE wework_notifications.user_id = 151 AND wework_notifications.kind IN ('assignment', 'mention', 'execution', 'issue_dispatch_assignment', 'issue_shared') AND wework_notifications.is_read = FALSE";
        assert_eq!(
            unread_count_sql(151, Some(Category::Collaboration)),
            expected
        );
    }

    #[test]
    fn empty_url_serializes_as_null() {
        assert_eq!(serialize_url(""), None);
    }

    #[test]
    fn non_empty_url_serializes_as_string() {
        assert_eq!(
            serialize_url("wework://boards/1"),
            Some("wework://boards/1".to_string())
        );
    }

    #[test]
    fn timestamp_renders_utc_isoformat() {
        let dt = NaiveDate::from_ymd_opt(2026, 9, 10)
            .unwrap()
            .and_hms_opt(10, 50, 56)
            .unwrap();
        assert_eq!(pydantic_timestamp(dt), "2026-09-10T10:50:56+00:00");
    }

    #[tokio::test]
    async fn unread_total_reuses_only_complete_first_pages() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};
        for (offset, size, total, reads) in [(0, 0, 0, 1), (0, 2, 1, 1), (0, 3, 3, 2), (2, 1, 3, 2)]
        {
            let db = MysqlRows::start_results(move |sql| {
                if sql.starts_with("SELECT count") {
                    let row = vec![("count_1", I64(3))];
                    return (row.clone(), vec![row]);
                }
                let row = |id| {
                    vec![
                        ("wework_notifications_id", Text(format!("n{id}"))),
                        ("wework_notifications_user_id", I32(151)),
                        ("wework_notifications_actor_user_id", I32(0)),
                        ("wework_notifications_kind", Text("message".into())),
                        ("wework_notifications_title", Text("Title".into())),
                        ("wework_notifications_body", Text("Body".into())),
                        ("wework_notifications_url", Text(String::new())),
                        ("wework_notifications_payload", Text("{}".into())),
                        ("wework_notifications_created_at", DateTime),
                        ("wework_notifications_is_read", I8((id == 1) as i8)),
                        ("wework_notifications_read_status_changed_at", DateTime),
                    ]
                };
                (row(0), (0..size).map(row).collect())
            })
            .await;
            let query = InboxQuery {
                offset: Some(offset),
                limit: Some(2),
                category: Some("general".into()),
            };
            let view = inbox(&db.mysql, 151, &query).await.unwrap();
            assert_eq!(view.unread_count, total);
            assert_eq!(view.next_offset, (size > 2).then_some(offset + 2));
            assert_eq!(db.queries().len(), reads);
        }
    }

    #[test]
    fn empty_inbox_matches_recorded_body() {
        let body = inbox_view(Vec::new(), 0, None);
        assert_eq!(
            serde_json::to_string(&body).unwrap(),
            r#"{"items":[],"unread_count":0,"next_offset":null}"#
        );
    }

    #[test]
    fn next_offset_present_when_more_rows() {
        let body = inbox_view(Vec::new(), 0, Some(50));
        assert_eq!(
            serde_json::to_string(&body).unwrap(),
            r#"{"items":[],"unread_count":0,"next_offset":50}"#
        );
    }

    #[test]
    fn notification_view_renders_unread_row() {
        let row = NotificationRow {
            id: "abc".to_string(),
            user_id: 151,
            actor_user_id: 0,
            kind: "message".to_string(),
            title: "Title".to_string(),
            body: "Body".to_string(),
            url: String::new(),
            payload: Json(json!({}).into()),
            created_at: NaiveDate::from_ymd_opt(2026, 9, 10)
                .unwrap()
                .and_hms_opt(10, 50, 56)
                .unwrap(),
            is_read: 0,
            read_status_changed_at: NaiveDate::from_ymd_opt(2026, 9, 10)
                .unwrap()
                .and_hms_opt(10, 50, 56)
                .unwrap(),
        };
        let view = wegent_backend_test_support::serialized(notification_view(&row)).unwrap();
        let expected = json!({
            "id": "abc",
            "kind": "message",
            "title": "Title",
            "body": "Body",
            "url": null,
            "payload": {},
            "created_at": "2026-09-10T10:50:56+00:00",
            "read_at": null,
        });
        assert_eq!(view, expected);
    }

    #[test]
    fn notification_view_renders_read_row() {
        let row = NotificationRow {
            id: "abc".to_string(),
            user_id: 151,
            actor_user_id: 0,
            kind: "message".to_string(),
            title: "Title".to_string(),
            body: "Body".to_string(),
            url: "wework://boards/1".to_string(),
            payload: Json(json!({"k": "v"}).into()),
            created_at: NaiveDate::from_ymd_opt(2026, 9, 10)
                .unwrap()
                .and_hms_opt(10, 50, 56)
                .unwrap(),
            is_read: 1,
            read_status_changed_at: NaiveDate::from_ymd_opt(2026, 9, 10)
                .unwrap()
                .and_hms_opt(11, 0, 0)
                .unwrap(),
        };
        let view = wegent_backend_test_support::serialized(notification_view(&row)).unwrap();
        let expected = json!({
            "id": "abc",
            "kind": "message",
            "title": "Title",
            "body": "Body",
            "url": "wework://boards/1",
            "payload": {"k": "v"},
            "created_at": "2026-09-10T10:50:56+00:00",
            "read_at": "2026-09-10T11:00:00+00:00",
        });
        assert_eq!(view, expected);
    }
}
