// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/users/search` — search users by username or email.
//!
//! Mirrors `app.api.endpoints.users.search_users`: case-insensitive
//! `LIKE %q%` over `user_name` and `email`, restricted to active users,
//! excluding the current user, limited (default 20, 1..=100).
//! With exact=true, look up a single account name without exposing its email.
use serde::Deserialize;
use serde_json::json;

pub mod auth;
pub mod auth_error;

use crate::http_compat::FastApiError;
use crate::state::AppState;
use auth::get_current_user;

/// Active session user using the compact user projection emitted by these
/// user-directory endpoints.
pub struct UsersSearchUser(pub auth::UserRow);

impl std::ops::Deref for UsersSearchUser {
    type Target = auth::UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

const USERS_SEARCH_MISSING: &str = "Wegent-Users-Search-Missing";
const USERS_SEARCH_INACTIVE: &str = "Wegent-Users-Search-Inactive";

impl brz_http_server::Authenticator<UsersSearchUser> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<UsersSearchUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        get_current_user(&self.state().auth, &self.state().mysql, authorization)
            .await
            .map(UsersSearchUser)
            .map_err(|error| {
                if error.status() == brz_http_server::StatusCode::INTERNAL_SERVER_ERROR {
                    brz_http_server::AuthFailure::Internal
                } else if error.detail() == "Not authenticated" {
                    brz_http_server::AuthFailure::missing_credentials(USERS_SEARCH_MISSING)
                } else if error.detail() == "User not activated" {
                    brz_http_server::AuthFailure::invalid_credentials(USERS_SEARCH_INACTIVE)
                } else {
                    brz_http_server::AuthFailure::invalid_credentials("Bearer")
                }
            })
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a UsersSearchUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;

        match failure {
            brz_http_server::AuthFailure::MissingCredentials {
                challenge: USERS_SEARCH_MISSING,
            } => crate::http_compat::FastApiError::unauthorized("Not authenticated"),
            brz_http_server::AuthFailure::InvalidCredentials {
                challenge: USERS_SEARCH_INACTIVE,
            } => crate::http_compat::FastApiError::unauthorized("User not activated"),
            brz_http_server::AuthFailure::Internal | brz_http_server::AuthFailure::Unavailable => {
                crate::http_compat::FastApiError::detail(
                    brz_http_server::StatusCode::INTERNAL_SERVER_ERROR,
                    "Internal server error",
                )
            }
            _ => crate::http_compat::FastApiError::unauthorized("Could not validate credentials"),
        }
        .into_http_error(arena)
    }
}

/// Query parameters (`q` min_length=1; `limit` 1..=100, default 20).
///
/// Values are captured as strings so a missing or non-integer `limit` is
/// validated here with the app's `422` handler body instead of the router's
/// bare `400` rejection.
#[derive(Debug, Deserialize)]
pub struct SearchParams {
    q: Option<String>,
    limit: Option<String>,
    #[serde(default)]
    exact: bool,
}

impl SearchParams {
    /// FastAPI validates both query fields and reports every failure in
    /// declaration order (`q` before `limit`); the app's
    /// `validation_exception_handler` wraps the entries as
    /// `{"error_code":422,"detail":"Request parameter validation failed",
    /// "errors":[...]}`.
    fn validated(self) -> Result<(String, u32), FastApiError> {
        let mut errors = Vec::new();
        let q = match self.q {
            Some(q) if !q.is_empty() => Some(q),
            Some(q) => {
                errors.push(validation_error(
                    "q",
                    "string_too_short",
                    "String should have at least 1 character",
                    json!(q),
                    Some(json!({"min_length": 1})),
                ));
                None
            }
            None => {
                errors.push(json!({
                    "type": "missing",
                    "loc": ["query", "q"],
                    "msg": "Field required",
                    "input": null,
                }));
                None
            }
        };
        let limit = match self.limit.as_deref() {
            None => Some(20),
            Some(raw) => match parse_query_int(raw) {
                QueryInt::Value(value) if value < 1 => {
                    errors.push(validation_error(
                        "limit",
                        "greater_than_equal",
                        "Input should be greater than or equal to 1",
                        json!(raw),
                        Some(json!({"ge": 1})),
                    ));
                    None
                }
                QueryInt::Value(value) if value > 100 => {
                    errors.push(validation_error(
                        "limit",
                        "less_than_equal",
                        "Input should be less than or equal to 100",
                        json!(raw),
                        Some(json!({"le": 100})),
                    ));
                    None
                }
                QueryInt::Value(value) => Some(value as u32),
                QueryInt::AboveRange => {
                    errors.push(validation_error(
                        "limit",
                        "less_than_equal",
                        "Input should be less than or equal to 100",
                        json!(raw),
                        Some(json!({"le": 100})),
                    ));
                    None
                }
                QueryInt::BelowRange => {
                    errors.push(validation_error(
                        "limit",
                        "greater_than_equal",
                        "Input should be greater than or equal to 1",
                        json!(raw),
                        Some(json!({"ge": 1})),
                    ));
                    None
                }
                QueryInt::Invalid => {
                    errors.push(validation_error(
                        "limit",
                        "int_parsing",
                        "Input should be a valid integer, unable to parse string as an integer",
                        json!(raw),
                        None,
                    ));
                    None
                }
            },
        };
        match (q, limit) {
            (Some(q), Some(limit)) => Ok((q, limit)),
            _ => Err(FastApiError::request_validation(errors)),
        }
    }
}

/// One FastAPI query-validation entry: `{type, loc, msg, input}` plus `ctx`
/// for constraint failures.
fn validation_error(
    field: &str,
    kind: &str,
    message: &str,
    input: serde_json::Value,
    ctx: Option<serde_json::Value>,
) -> serde_json::Value {
    let mut entry = json!({
        "type": kind,
        "loc": ["query", field],
        "msg": message,
        "input": input,
    });
    if let Some(ctx) = ctx {
        entry["ctx"] = ctx;
    }
    entry
}

/// The outcome of pydantic's lax string-to-int parsing for an `int` query
/// parameter. Values outside `i128` are classified by sign because the only
/// callers apply bounded constraints (`1..=100`).
enum QueryInt {
    Value(i128),
    AboveRange,
    BelowRange,
    Invalid,
}

/// Pydantic accepts surrounding whitespace, Python's digit-separating
/// underscores, and an all-zero fractional part (`"5.0"`) when reading an
/// `int` from a query string.
fn parse_query_int(raw: &str) -> QueryInt {
    let trimmed = raw.trim();
    let Some(normalized) = remove_digit_underscores(trimmed) else {
        return QueryInt::Invalid;
    };
    let (negative, unsigned) = match normalized.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (
            false,
            normalized.strip_prefix('+').unwrap_or(normalized.as_str()),
        ),
    };
    let (whole, _fractional) = match unsigned.split_once('.') {
        Some((whole, fractional)) => {
            if fractional.is_empty() || !fractional.bytes().all(|byte| byte == b'0') {
                return QueryInt::Invalid;
            }
            (whole, true)
        }
        None => (unsigned, false),
    };
    if whole.is_empty() || !whole.bytes().all(|byte| byte.is_ascii_digit()) {
        return QueryInt::Invalid;
    }
    match whole.parse::<i128>() {
        Ok(value) if negative => QueryInt::Value(-value),
        Ok(value) => QueryInt::Value(value),
        Err(_) if negative => QueryInt::BelowRange,
        Err(_) => QueryInt::AboveRange,
    }
}

/// Remove Python's single underscores between digits; any other underscore
/// placement makes the integer unparsable.
fn remove_digit_underscores(text: &str) -> Option<String> {
    if !text.contains('_') {
        return Some(text.to_owned());
    }
    let bytes = text.as_bytes();
    let mut normalized = String::with_capacity(text.len());
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'_' {
            let previous_is_digit = index > 0 && bytes[index - 1].is_ascii_digit();
            let next_is_digit = index + 1 < bytes.len() && bytes[index + 1].is_ascii_digit();
            if !previous_is_digit || !next_is_digit {
                return None;
            }
        } else {
            normalized.push(*byte as char);
        }
    }
    Some(normalized)
}

/// The search query's row shape: the full `db.query(User)` projection (all
/// twelve mapped columns, aliased `users_<column>`) so the prepared
/// statement matches the recorded exchange. Only `id`, `user_name`, and
/// `email` are consumed.
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct UserSearchRecord {
    #[mysql(rename = "users_id")]
    id: i32,
    #[mysql(rename = "users_user_name")]
    user_name: String,
    #[mysql(rename = "users_email")]
    email: Option<String>,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_password_hash")]
    users_password_hash: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_git_info")]
    git_info: brz_mysql::Json<brz_json::OpaqueJson>,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_is_active")]
    is_active: i8,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_role")]
    role: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_auth_source")]
    auth_source: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_preferences")]
    preferences: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_created_at")]
    created_at: chrono::NaiveDateTime,
    #[allow(dead_code, reason = "selected to match the source column list")]
    #[mysql(rename = "users_updated_at")]
    updated_at: chrono::NaiveDateTime,
}

/// `UserSearchItem` (`app.api.endpoints.users.UserSearchItem`).
#[derive(Debug, serde::Serialize)]
pub struct UserSearchItem {
    id: i32,
    user_name: String,
    email: Option<String>,
}

#[derive(serde::Serialize, brz_mysql::FromMysqlRow)]
struct AccountAddress {
    id: i32,
    user_name: String,
}

#[derive(serde::Serialize)]
#[serde(untagged)]
enum UserSearchResponse {
    Directory {
        users: Vec<UserSearchItem>,
        total: usize,
    },
    Exact {
        users: Vec<AccountAddress>,
        total: usize,
    },
}

/// GET /api/users/search: the users-search free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/users/search")]
async fn search_users(
    #[inject(state)] state: &AppState,
    // The source dependency is `security.get_runtime_account`, whose personal
    // API key lookup passes `update_last_used_at=False`.
    #[auth] current_user: crate::auth::ReadOnlyRuntimeAccount,
    query: brz_http_server::Query<SearchParams>,
) -> Result<UserSearchResponse, FastApiError> {
    search(&state.mysql, current_user.id, query.0).await
}

/// The source `db.query(User).filter(...)` statement SQLAlchemy renders for
/// the search: every mapped column, aliased `users_<column>`, with the
/// `ilike` predicates rendered as explicit `lower(...) LIKE lower(?)`.
const USER_SEARCH_QUERY: &str = "SELECT users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at \
     FROM users \
     WHERE users.is_active IS true AND users.id != ? \
     AND (lower(users.user_name) LIKE lower(?) OR lower(users.email) LIKE lower(?)) \
     ORDER BY users.user_name = ? DESC, users.id LIMIT ?";

/// Handler body for `GET /api/users/search`.
async fn search(
    mysql: &impl brz_mysql::Mysql,
    actor_id: i32,
    params: SearchParams,
) -> Result<UserSearchResponse, FastApiError> {
    let exact = params.exact;
    let (q, limit) = params.validated()?;
    if exact {
        // The unique account index uses a case- and accent-insensitive collation.
        // Require the exact spelling after the indexed seek to prevent misdelivery.
        let row: Option<AccountAddress> = mysql
            .fetch_optional(
                "SELECT id, user_name FROM users WHERE user_name=? AND is_active IS TRUE AND id!=?",
                (q.as_str(), actor_id),
            )
            .await
            .map_err(auth_error::AuthError::dependency)?;
        let users: Vec<_> = row.filter(|user| user.user_name == q).into_iter().collect();
        return Ok(UserSearchResponse::Exact {
            total: users.len(),
            users,
        });
    }
    let users = search_active_users(mysql, actor_id, &q, limit)
        .await
        .map_err(auth_error::AuthError::dependency)?;
    Ok(UserSearchResponse::Directory {
        total: users.len(),
        users,
    })
}

/// Search active accounts other than the caller. Both the HTTP directory
/// and the project member invitation tool use this ordering and projection.
pub async fn search_active_users(
    mysql: &impl brz_mysql::Mysql,
    actor_id: i32,
    query: &str,
    limit: u32,
) -> Result<Vec<UserSearchItem>, brz_mysql::MysqlError> {
    let pattern = format!("%{query}%");
    let rows: Vec<UserSearchRecord> = mysql
        .fetch_all(
            USER_SEARCH_QUERY,
            (actor_id, pattern.as_str(), pattern.as_str(), query, limit),
        )
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| UserSearchItem {
            id: row.id,
            user_name: row.user_name,
            email: row.email,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_http_server::StatusCode;

    #[tokio::test]
    async fn exact_lookup_returns_only_the_identified_account_and_rejects_collation_aliases() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

        let database = MysqlRows::start(|_| {
            vec![
                ("id", Value::I32(8)),
                ("user_name", Value::Text("René".into())),
            ]
        })
        .await;
        for (name, users) in [
            ("René", json!([{"id":8,"user_name":"René"}])),
            ("Rene", json!([])),
            ("rené", json!([])),
        ] {
            let query = format!("q={name}&limit=8&exact=true");
            let brz_http_server::Query(params) =
                brz_http_server::__private::query_object(Some(&query)).unwrap();
            let result = search(&database.mysql, 7, params).await.unwrap();
            let total = users.as_array().unwrap().len();
            assert_eq!(json!(result), json!({"users":users, "total":total}));
        }
    }

    #[test]
    fn empty_q_is_rejected() {
        let params = SearchParams {
            exact: false,
            q: Some(String::new()),
            limit: Some("20".to_string()),
        };
        let error = params.validated().unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn query_validation_uses_the_application_422_body() {
        let missing = SearchParams {
            exact: false,
            q: None,
            limit: None,
        }
        .validated()
        .unwrap_err();
        assert_eq!(missing.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = missing.body_json();
        assert_eq!(body["detail"], "Request parameter validation failed");
        assert_eq!(body["errors"][0]["type"], "missing");
        assert_eq!(body["errors"][0]["loc"], serde_json::json!(["query", "q"]));
        assert_eq!(body["errors"][0]["input"], serde_json::Value::Null);

        let unparsable = SearchParams {
            exact: false,
            q: Some("jia".to_string()),
            limit: Some("abc".to_string()),
        }
        .validated()
        .unwrap_err();
        let body = unparsable.body_json();
        assert_eq!(body["errors"][0]["type"], "int_parsing");
        assert_eq!(body["errors"][0]["input"], "abc");

        // Both fields are validated and reported together, in declaration
        // order.
        let both = SearchParams {
            exact: false,
            q: Some(String::new()),
            limit: Some("0".to_string()),
        }
        .validated()
        .unwrap_err();
        let body = both.body_json();
        assert_eq!(body["errors"][0]["loc"], serde_json::json!(["query", "q"]));
        assert_eq!(body["errors"][0]["ctx"]["min_length"], 1);
        assert_eq!(
            body["errors"][1]["loc"],
            serde_json::json!(["query", "limit"])
        );
        assert_eq!(body["errors"][1]["input"], "0");
        assert_eq!(body["errors"][1]["ctx"]["ge"], 1);
    }

    #[test]
    fn query_int_parsing_follows_pydantic() {
        for (raw, expected) in [(" 20 ", 20), ("5.0", 5), ("1_0", 10)] {
            assert_eq!(
                SearchParams {
                    exact: false,
                    q: Some("jia".to_string()),
                    limit: Some(raw.to_string()),
                }
                .validated()
                .unwrap(),
                ("jia".to_string(), expected)
            );
        }
        // Integers past i128 still satisfy `le`/`ge` instead of failing to
        // parse.
        let huge = SearchParams {
            exact: false,
            q: Some("jia".to_string()),
            limit: Some("9".repeat(400)),
        }
        .validated()
        .unwrap_err();
        assert_eq!(huge.body_json()["errors"][0]["type"], "less_than_equal");
        let tiny = SearchParams {
            exact: false,
            q: Some("jia".to_string()),
            limit: Some(format!("-{}", "9".repeat(400))),
        }
        .validated()
        .unwrap_err();
        assert_eq!(tiny.body_json()["errors"][0]["type"], "greater_than_equal");
    }

    #[test]
    fn limit_bounds_are_enforced() {
        for limit in ["0", "101"] {
            let params = SearchParams {
                exact: false,
                q: Some("jia".to_string()),
                limit: Some(limit.to_string()),
            };
            let error = params.validated().unwrap_err();
            assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        }
        let params = SearchParams {
            exact: false,
            q: Some("jia".to_string()),
            limit: Some("100".to_string()),
        };
        assert_eq!(params.validated().unwrap(), ("jia".to_string(), 100));
        let params = SearchParams {
            exact: false,
            q: Some("jia".to_string()),
            limit: Some("1".to_string()),
        };
        assert_eq!(params.validated().unwrap(), ("jia".to_string(), 1));
    }

    #[test]
    fn default_limit_is_20() {
        let brz_http_server::Query(params) =
            brz_http_server::__private::query_object::<SearchParams>(Some("q=jia+xuan")).unwrap();
        assert!(!params.exact);
        assert_eq!(params.validated().unwrap(), ("jia xuan".to_string(), 20));
    }

    #[test]
    fn pattern_wraps_query() {
        let params = SearchParams {
            exact: false,
            q: Some("jia xuan".to_string()),
            limit: None,
        };
        let (q, _) = params.validated().unwrap();
        assert_eq!(q, "jia xuan");
        assert_eq!(format!("%{q}%"), "%jia xuan%");
    }

    /// The search statement carries the full `db.query(User)` projection and
    /// the source's `lower(...) LIKE lower(?)` predicates, matching the
    /// recorded prepared-statement exchange.
    #[test]
    fn search_statement_matches_the_source_rendering() {
        assert!(USER_SEARCH_QUERY.contains("users.id AS users_id"));
        assert!(USER_SEARCH_QUERY.contains(
            "users.preferences AS users_preferences, users.created_at AS users_created_at"
        ));
        assert!(USER_SEARCH_QUERY.contains("users.is_active IS true"));
        assert!(USER_SEARCH_QUERY.ends_with("ORDER BY users.user_name = ? DESC, users.id LIMIT ?"));
        assert!(
            USER_SEARCH_QUERY.contains(
                "lower(users.user_name) LIKE lower(?) OR lower(users.email) LIKE lower(?)"
            )
        );
    }
}
