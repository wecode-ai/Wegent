// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use jsonwebtoken::EncodingKey;

fn config() -> AuthConfig {
    AuthConfig {
        jwt_key: "test-key".to_string(),
        legacy_jwt_keys: Vec::new(),
        algorithm: "HS256".to_string(),
    }
}

fn header(value: &'static str) -> Option<&'static str> {
    Some(value)
}

fn token_for(claims: serde_json::Value) -> String {
    let header = jsonwebtoken::Header::new(Algorithm::HS256);
    let key = EncodingKey::from_secret("test-key".as_bytes());
    jsonwebtoken::encode(&header, &claims, &key).unwrap()
}

#[test]
fn extracts_bearer_token() {
    assert_eq!(
        extract_authorization_token(header("Bearer abc.def")),
        "abc.def"
    );
    assert_eq!(extract_authorization_token(header("bearer abc")), "abc");
    assert_eq!(extract_authorization_token(header("abc")), "abc");
    assert_eq!(extract_authorization_token(None), "");
}

/// The recorded source sends one `COM_QUERY` with the user name inlined.
#[test]
fn by_name_lookup_matches_the_recorded_text_protocol_statement() {
    assert_eq!(
        user_by_name_text_query("qindi"),
        "SELECT users.id AS users_id, users.user_name AS users_user_name, users.password_hash AS users_password_hash, users.email AS users_email, users.git_info AS users_git_info, users.is_active AS users_is_active, users.`role` AS users_role, users.auth_source AS users_auth_source, users.preferences AS users_preferences, users.created_at AS users_created_at, users.updated_at AS users_updated_at \nFROM users \nWHERE users.user_name = 'qindi' \n LIMIT 1"
    );
}

#[test]
fn quote_literal_escapes_like_pymysql() {
    assert_eq!(quote_literal("o'brien\\x"), "'o\\'brien\\\\x'");
    assert_eq!(quote_literal("微博"), "'微博'");
}

#[test]
fn bearer_credential_matches_source_scheme() {
    assert_eq!(bearer_credential(header("Bearer abc")), Some("abc"));
    assert_eq!(bearer_credential(header("bearer abc")), Some("abc"));
    assert_eq!(bearer_credential(header("BEARER abc")), Some("abc"));
    // Only the scheme selects the branch; the credential itself is
    // forwarded verbatim, including an empty one.
    assert_eq!(bearer_credential(header("Bearer ")), Some(""));
    assert_eq!(bearer_credential(header("Bearer")), Some(""));
    assert_eq!(bearer_credential(header("abc")), None);
    assert_eq!(bearer_credential(header("Basic abc")), None);
    assert_eq!(bearer_credential(header("")), None);
    assert_eq!(bearer_credential(None), None);
}

/// The recorded representative sends no `Authorization` header, which the
/// source scheme rejects with `401 "Not authenticated"` before any
/// verification or user lookup runs.
#[tokio::test]
async fn missing_bearer_credential_is_not_authenticated() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    for (authorization, label) in [
        (None, "no header"),
        (header(""), "empty header"),
        (header("Basic abc"), "non-bearer scheme"),
    ] {
        let error = get_current_user(&config(), &mysql, authorization)
            .await
            .err()
            .unwrap_or_else(|| panic!("{label} must be rejected"));
        assert!(
            matches!(error, AuthFailure::NotAuthenticated),
            "{label} reports the wrong failure"
        );
    }
    assert!(
        mysql.queries().is_empty(),
        "the scheme rejects before the user lookup"
    );
}

/// An empty `Bearer` credential reaches verification and reports the
/// invalid-credential detail instead.
#[tokio::test]
async fn empty_bearer_credential_is_invalid_credentials() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    for value in ["Bearer ", "Bearer"] {
        let error = get_current_user(&config(), &mysql, header(value))
            .await
            .err()
            .unwrap_or_else(|| panic!("{value:?} must be rejected"));
        assert!(
            matches!(error, AuthFailure::InvalidCredentials),
            "{value:?} reports the wrong failure"
        );
    }
}

#[test]
fn session_reject_details_follow_the_failure() {
    for (failure, detail) in [
        (AuthFailure::NotAuthenticated, "Not authenticated"),
        (
            AuthFailure::InvalidCredentials,
            "Could not validate credentials",
        ),
        (AuthFailure::UserNotActivated, "User not activated"),
    ] {
        assert_eq!(session_auth_detail(session_auth_failure(failure)), detail);
    }
}

#[test]
fn verifies_session_token_and_rejects_scoped_tokens() {
    let token = token_for(serde_json::json!({"sub": "guofeng10"}));
    assert_eq!(verify_token(&config(), &token).unwrap(), "guofeng10");

    let scoped = token_for(serde_json::json!({"sub": "u", "scope": "read"}));
    assert!(verify_token(&config(), &scoped).is_err());

    let service = token_for(serde_json::json!({"sub": "u", "token_use": "api_key"}));
    assert!(verify_token(&config(), &service).is_err());

    let wework = token_for(serde_json::json!({"sub": "u", "token_use": "wework_access"}));
    assert_eq!(verify_token(&config(), &wework).unwrap(), "u");
}

/// The deferred principal resolves only the credential; the handler runs
/// the user lookup on its writer transaction with the same 401 mapping.
#[test]
fn deferred_session_principal_keeps_the_source_credential_failures() {
    assert!(matches!(
        verify_session_token(&config(), None),
        Err(AuthFailure::NotAuthenticated)
    ));
    assert!(matches!(
        verify_session_token(&config(), header("Basic abc")),
        Err(AuthFailure::NotAuthenticated)
    ));
    assert!(matches!(
        verify_session_token(&config(), header("Bearer not-a-jwt")),
        Err(AuthFailure::InvalidCredentials)
    ));
    let token = token_for(serde_json::json!({"sub": "shangpeng"}));
    let authorization = format!("Bearer {token}");
    assert_eq!(
        verify_session_token(&config(), Some(authorization.as_str())).ok(),
        Some("shangpeng".to_string())
    );
}

#[test]
fn present_exp_and_nbf_are_validated_without_leeway() {
    // python-jose's default decode options validate a present `exp`/`nbf`
    // with zero leeway, so a session token the source rejects must not pass
    // here on `jsonwebtoken`'s 60-second default leeway or its skipped `nbf`.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock after the epoch")
        .as_secs() as i64;

    let expired = token_for(serde_json::json!({"sub": "u", "exp": now - 30}));
    assert!(verify_token(&config(), &expired).is_err());

    let not_yet_valid = token_for(serde_json::json!({"sub": "u", "nbf": now + 30}));
    assert!(verify_token(&config(), &not_yet_valid).is_err());

    let current = token_for(serde_json::json!({"sub": "u", "exp": now + 30, "nbf": now - 30}));
    assert_eq!(verify_token(&config(), &current).unwrap(), "u");
}

#[test]
fn rejects_wrong_signature_and_missing_sub() {
    let foreign = {
        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret("other-key".as_bytes());
        jsonwebtoken::encode(&header, &serde_json::json!({"sub": "u"}), &key).unwrap()
    };
    assert!(verify_token(&config(), &foreign).is_err());

    let missing_sub = token_for(serde_json::json!({"n": 1}));
    assert!(verify_token(&config(), &missing_sub).is_err());
}

#[test]
fn python_scope_truthiness_matches_session_classification() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../tests/fixtures/jwt-python-jose.json")).unwrap();
    for case in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|case| case["name"].as_str().unwrap().starts_with("scope_"))
    {
        assert_eq!(
            verify_token(&config(), &token_for(case["claims"].clone())).is_ok(),
            case["session_valid"].as_bool().unwrap(),
            "Python session case {}",
            case["name"]
        );
    }
}

#[tokio::test]
async fn reader_failure_stays_a_server_error() {
    let mysql = crate::sql_test_support::KindQueryCapture::failing_reads();
    let token = token_for(serde_json::json!({"sub":"u"}));
    let authorization = format!("Bearer {token}");
    let failure = get_current_user(&config(), &mysql, Some(&authorization))
        .await
        .expect_err("reader must fail");
    assert!(matches!(failure, AuthFailure::Dependency));
    assert_eq!(mysql.queries().len(), 1);

    use brz_http_server::IntoHttpError as _;
    let arena = brz_http_server::EphemeralBytesArena::new(256);
    let response = session_auth_error(failure).into_http_error(&arena);
    assert_eq!(
        response.status(),
        brz_http_server::StatusCode::INTERNAL_SERVER_ERROR
    );
}

#[test]
fn unsupported_configured_algorithm_cannot_fall_back_to_hs256() {
    let token = token_for(serde_json::json!({"sub":"u"}));
    let mut config = config();
    config.algorithm = "RS256".to_string();
    assert!(verify_token(&config, &token).is_err());
}

#[test]
fn rotates_to_legacy_keys() {
    let config = AuthConfig {
        jwt_key: "new-key".to_string(),
        legacy_jwt_keys: vec!["old-key".to_string()],
        algorithm: "HS256".to_string(),
    };
    let legacy = {
        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret("old-key".as_bytes());
        jsonwebtoken::encode(&header, &serde_json::json!({"sub": "legacy-user"}), &key).unwrap()
    };
    assert_eq!(verify_token(&config, &legacy).unwrap(), "legacy-user");
}

struct UnusedModelKeys;

impl crate::runtime_model_auth::PersonalModelKeyReader for UnusedModelKeys {
    fn owner_id<'a>(
        &'a self,
        _token: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<i32, AuthFailure>> + Send + 'a>>
    {
        Box::pin(async { Err(AuthFailure::InvalidCredentials) })
    }
}

fn test_authenticator(mysql: brz_mysql::MysqlService) -> AppAuthenticator {
    let auth = config();
    let services = Arc::new(AuthServices {
        jwt_secret_keys: vec![Arc::from(auth.jwt_key.as_str())],
        jwt_algorithm: auth.algorithm.clone(),
        auth,
        mysql: mysql.clone(),
        admin_password_setup_required_at_startup: None,
        internal_chat: crate::config::InternalChatConfig {
            internal_service_token: None,
            max_extracted_text_length: 0,
            attachment_inject_max_chars: 0,
        },
        user_reader: Arc::new(crate::user_reader::PublicUserReader::new(mysql)),
        runtime_model_keys: Arc::new(UnusedModelKeys),
    });
    AppAuthenticator::new(services)
}

fn user_sql_row(
    id: i32,
    user_name: &str,
    is_active: i8,
) -> crate::sql_test_support::mysql_rows::Row {
    use crate::sql_test_support::mysql_rows::Value as SqlValue;
    vec![
        ("users_id", SqlValue::I32(id)),
        ("users_user_name", SqlValue::Text(user_name.to_string())),
        ("users_password_hash", SqlValue::Text(String::new())),
        ("users_email", SqlValue::Null),
        ("users_git_info", SqlValue::Text("{}".to_string())),
        ("users_is_active", SqlValue::I8(is_active)),
        ("users_role", SqlValue::Text("user".to_string())),
        ("users_auth_source", SqlValue::Text("local".to_string())),
        ("users_preferences", SqlValue::Text("{}".to_string())),
        ("users_created_at", SqlValue::DateTime),
        ("users_updated_at", SqlValue::DateTime),
    ]
}

#[tokio::test]
async fn session_user_without_git_credentials_accepts_sql_null() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

    let db = MysqlRows::start(|_| {
        let mut row = user_sql_row(7, "alice", 1);
        row.iter_mut()
            .find(|(name, _)| *name == "users_git_info")
            .unwrap()
            .1 = Value::Null;
        row
    })
    .await;

    let user = active_user_by_name(&db.mysql, "alice").await.unwrap();
    assert_eq!(user.id, 7);
    assert!(user.git_info.0.to_value().is_null());
}

fn api_key_sql_schema() -> crate::sql_test_support::mysql_rows::Row {
    use crate::sql_test_support::mysql_rows::Value as SqlValue;
    vec![
        ("api_keys_id", SqlValue::I32(0)),
        ("api_keys_user_id", SqlValue::I32(0)),
        ("api_keys_expires_at", SqlValue::Null),
    ]
}

fn api_key_sql_row(user_id: i32, _key_type: &str) -> crate::sql_test_support::mysql_rows::Row {
    use crate::sql_test_support::mysql_rows::Value as SqlValue;
    vec![
        ("api_keys_id", SqlValue::I32(7)),
        ("api_keys_user_id", SqlValue::I32(user_id)),
        ("api_keys_expires_at", SqlValue::Null),
    ]
}

struct RuntimeAccountProbe;

impl brz_http_server::Handler<AppAuthenticator> for RuntimeAccountProbe {
    async fn call<'a>(
        &'a self,
        request: brz_http_server::Request<'a>,
        authenticator: &'a AppAuthenticator,
    ) -> brz_http_server::Response {
        let auth_request = brz_http_server::AuthRequest::from_request(&request);
        match <AppAuthenticator as brz_http_server::Authenticator<RuntimeAccount>>::authenticate(
            authenticator,
            auth_request,
        )
        .await
        {
            Ok(account) => {
                let body = serde_json::json!({
                    "id": account.id,
                    "user_name": account.user_name,
                    "via_device_key": account.via_device_key,
                })
                .to_string();
                brz_http_server::Response::owned_bytes(brz_http_server::StatusCode::OK, body)
                    .content_type("application/json")
            }
            Err(failure) => {
                <AppAuthenticator as brz_http_server::Authenticator<RuntimeAccount>>::reject(
                    authenticator,
                    auth_request,
                    failure,
                    request.response_arena(),
                )
            }
        }
    }
}

async fn probe_runtime_account(
    mysql: brz_mysql::MysqlService,
    authorization: Option<&str>,
) -> (u16, serde_json::Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let server = brz_http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        RuntimeAccountProbe,
        test_authenticator(mysql),
    )
    .await
    .unwrap();
    let addr = server.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        server
            .serve_until(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let auth_header = authorization
        .map(|value| format!("Authorization: {value}\r\n"))
        .unwrap_or_default();
    let raw_request =
        format!("GET /probe HTTP/1.1\r\nHost: localhost\r\n{auth_header}Connection: close\r\n\r\n");
    stream.write_all(raw_request.as_bytes()).await.unwrap();
    let mut raw_response = Vec::new();
    stream.read_to_end(&mut raw_response).await.unwrap();
    let _ = stop.send(());
    task.await.unwrap();

    let text = String::from_utf8(raw_response).unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    let status = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let json = serde_json::from_str(body).unwrap_or_else(|_| serde_json::json!({"raw": body}));
    (status, json)
}

#[tokio::test]
async fn runtime_account_accepts_valid_device_key_and_falls_back_to_jwt() {
    let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start_results(|sql| {
        if sql.contains("FROM api_keys") {
            (api_key_sql_schema(), vec![api_key_sql_row(42, "personal")])
        } else {
            let row = user_sql_row(42, "alice", 1);
            (row.clone(), vec![row])
        }
    })
    .await;

    let (status, body) =
        probe_runtime_account(fixture.mysql.clone(), Some("Bearer wg-valid-device-key")).await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        serde_json::json!({
            "id": 42,
            "user_name": "alice",
            "via_device_key": true,
        })
    );

    let jwt = token_for(serde_json::json!({"sub": "alice"}));
    let (status, body) =
        probe_runtime_account(fixture.mysql.clone(), Some(&format!("Bearer {jwt}"))).await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        serde_json::json!({
            "id": 42,
            "user_name": "alice",
            "via_device_key": false,
        })
    );
}

#[tokio::test]
async fn runtime_account_rejects_missing_and_inactive_device_keys_with_401() {
    let missing_key = crate::sql_test_support::mysql_rows::MysqlRows::start_results(|sql| {
        if sql.contains("FROM api_keys") {
            (api_key_sql_schema(), vec![])
        } else {
            panic!("user lookup must not run for an unknown API key: {sql}");
        }
    })
    .await;
    let (status, body) =
        probe_runtime_account(missing_key.mysql.clone(), Some("Bearer wg-unknown")).await;
    assert_eq!(status, 401);
    assert_eq!(body["detail"], "Invalid or expired API key");

    let inactive_owner = crate::sql_test_support::mysql_rows::MysqlRows::start_results(|sql| {
        if sql.contains("FROM api_keys") {
            (api_key_sql_schema(), vec![api_key_sql_row(42, "personal")])
        } else {
            let row = user_sql_row(42, "inactive-alice", 0);
            (row.clone(), vec![row])
        }
    })
    .await;
    let (status, body) =
        probe_runtime_account(inactive_owner.mysql.clone(), Some("Bearer wg-inactive")).await;
    assert_eq!(status, 401);
    assert_eq!(body["detail"], "Invalid or expired API key");
}

#[tokio::test]
async fn runtime_account_maps_database_error_to_internal_failure() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("mysql://test:test@{}/test", listener.local_addr().unwrap());
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let capture = tokio::spawn(
        crate::sql_test_support::mysql_pool_server::capture_queries_until(listener, stopped),
    );
    let mysql = brz_mysql::MysqlService::connect_lazy(&url).unwrap();

    let (status, body) = probe_runtime_account(mysql, Some("Bearer wg-db-error-key")).await;
    let _ = stop.send(());
    let queries = capture.await.unwrap();

    assert_eq!(status, 500);
    assert_eq!(body["detail"], "Internal server error");
    assert!(
        queries.iter().any(|sql| sql.contains("FROM api_keys")),
        "expected api_keys query before DB failure, got {queries:?}"
    );
}

/// `get_runtime_account` (`verify_api_key(..., update_last_used_at=False)`)
/// resolves the personal key and its owner with exactly the two recorded text
/// statements; it must not add the `last_used_at` UPDATE, its commit, or the
/// post-commit attribute reloads.
#[tokio::test]
async fn read_only_runtime_account_reads_the_key_and_owner_without_a_write() {
    let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start_results(|sql| {
        if sql.contains("FROM api_keys") {
            (api_key_sql_schema(), vec![api_key_sql_row(42, "personal")])
        } else {
            let row = user_sql_row(42, "alice", 1);
            (row.clone(), vec![row])
        }
    })
    .await;

    let user = crate::flexible_auth::verify_personal_api_key_read_only(
        &fixture.mysql,
        "wg-valid-device-key",
    )
    .await
    .unwrap()
    .expect("active owner");
    assert_eq!(user.user_name, "alice");

    let requests: Vec<String> = fixture
        .requests()
        .into_iter()
        .map(|query| query.sql)
        .filter(|sql| !sql.trim_start().starts_with("SET "))
        .collect();
    assert_eq!(requests.len(), 2, "{requests:?}");
    assert!(requests[0].contains("FROM api_keys"), "{requests:?}");
    assert!(requests[1].contains("FROM users"), "{requests:?}");
    assert!(
        !requests.iter().any(|sql| sql.starts_with("UPDATE")),
        "read-only lookup must not write last_used_at: {requests:?}"
    );
}

#[tokio::test]
async fn model_proxy_personal_key_reads_on_the_request_transaction() {
    use crate::runtime_model_auth::{
        TransactionRuntimeModelUser, runtime_model_user_in_transaction,
    };
    use wegent_backend_persistence::transaction_outcome::{Completion, run};

    let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start_results(|sql| {
        if sql.contains("FROM api_keys") {
            (api_key_sql_schema(), vec![api_key_sql_row(42, "personal")])
        } else {
            let row = user_sql_row(42, "alice", 1);
            (row.clone(), vec![row])
        }
    })
    .await;
    let principal = TransactionRuntimeModelUser::PersonalKeyHash(crate::flexible_auth::hex_sha256(
        b"wg-valid-device-key",
    ));
    let (user, model, usage) = run(
        &fixture.mysql,
        async |transaction| {
            Ok(Completion::Rollback(
                runtime_model_user_in_transaction(transaction, principal).await?,
            ))
        },
        crate::http_compat::FastApiError::unhandled,
    )
    .await
    .unwrap();
    assert_eq!(user.user_name, "alice");
    assert!(usage.is_none());
    assert_eq!(model, None);
    let requests: Vec<_> = fixture
        .requests()
        .into_iter()
        .map(|query| query.sql)
        .filter(|sql| !sql.trim_start().starts_with("SET "))
        .collect();
    assert_eq!(requests.len(), 4, "{requests:?}");
    assert_eq!(requests[0], "BEGIN");
    assert!(requests[1].contains("FROM api_keys"));
    assert!(requests[2].contains("FROM users"));
    assert_eq!(requests[3], "ROLLBACK");
}

/// Verify the owner is checked again after the bookkeeping transaction.
#[tokio::test]
async fn api_key_update_rechecks_key_and_owner_together_after_commit() {
    let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start_results(|sql| {
        if sql.contains("FROM api_keys") {
            (api_key_sql_schema(), vec![api_key_sql_row(42, "personal")])
        } else {
            let row = user_sql_row(42, "alice", 1);
            (row.clone(), vec![row])
        }
    })
    .await;

    let user = crate::flexible_auth::verify_api_key(&fixture.mysql, "wg-valid-device-key")
        .await
        .unwrap()
        .expect("active owner");
    assert_eq!(user.user_name, "alice");

    let requests: Vec<String> = fixture
        .requests()
        .into_iter()
        .map(|query| query.sql)
        .filter(|sql| !sql.trim_start().starts_with("SET "))
        .collect();
    let begins: Vec<usize> = requests
        .iter()
        .enumerate()
        .filter(|(_, sql)| sql.eq_ignore_ascii_case("BEGIN"))
        .map(|(index, _)| index)
        .collect();
    assert_eq!(
        begins.len(),
        2,
        "the write and the reloads are transactions: {requests:?}"
    );
    let reload_begin = begins[1];
    assert!(
        requests
            .iter()
            .take(reload_begin)
            .any(|sql| sql.starts_with("UPDATE api_keys SET last_used_at=")),
        "reload transaction must follow the last_used_at write: {requests:?}"
    );
    assert_eq!(reload_begin + 2, requests.len() - 1, "{requests:?}");
    let recheck = &requests[reload_begin + 1];
    assert!(recheck.contains("JOIN api_keys ON api_keys.user_id = users.id"));
    assert!(recheck.contains("WHERE api_keys.id = 7 AND users.id = 42"));
    assert!(recheck.contains("api_keys.is_active = true"));
    assert!(recheck.contains("api_keys.key_type = 'personal'"));
    assert!(recheck.contains("api_keys.expires_at >= UTC_TIMESTAMP(6)"));
    assert!(
        requests
            .last()
            .is_some_and(|sql| sql.eq_ignore_ascii_case("COMMIT")),
        "reload transaction commits: {requests:?}"
    );
}

#[tokio::test]
async fn api_key_update_rejects_a_revoked_key_or_disabled_owner_after_commit() {
    for missing in [true, false] {
        let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start_results(move |sql| {
            if sql.contains("FROM api_keys") {
                (api_key_sql_schema(), vec![api_key_sql_row(42, "personal")])
            } else {
                let recheck = sql.contains("JOIN api_keys");
                let row = user_sql_row(42, "alice", if recheck { 0 } else { 1 });
                let rows = if recheck && missing {
                    vec![]
                } else {
                    vec![row.clone()]
                };
                (row, rows)
            }
        })
        .await;
        assert!(
            crate::flexible_auth::verify_api_key(&fixture.mysql, "wg-valid-device-key")
                .await
                .unwrap()
                .is_none()
        );
    }
}

/// The deferred principal reloads the owner on the handler's transaction.
#[tokio::test]
async fn deferred_api_key_reloads_run_inside_the_request_transaction() {
    let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start_results(|sql| {
        if sql.contains("FROM api_keys") {
            (api_key_sql_schema(), vec![api_key_sql_row(42, "personal")])
        } else {
            let row = user_sql_row(42, "alice", 1);
            (row.clone(), vec![row])
        }
    })
    .await;

    let user_id =
        crate::flexible_auth::verify_api_key_deferred(&fixture.mysql, "wg-valid-device-key")
            .await
            .unwrap()
            .expect("active owner");
    assert_eq!(user_id, 42);
    let authenticated: Vec<String> = fixture
        .requests()
        .into_iter()
        .map(|query| query.sql)
        .filter(|sql| !sql.trim_start().starts_with("SET "))
        .collect();
    assert!(
        authenticated
            .iter()
            .any(|sql| sql.starts_with("UPDATE api_keys SET last_used_at=")),
        "authentication writes last_used_at: {authenticated:?}"
    );
    assert!(
        !authenticated
            .iter()
            .any(|sql| sql.starts_with("SELECT") && sql.contains("WHERE api_keys.id = 7")),
        "the deferred principal must not reload the key before the request transaction: {authenticated:?}"
    );

    let mut completed = None;
    fixture
        .mysql
        .with_transaction(async |transaction| {
            completed = Some(
                crate::flexible_auth::deferred_user_in_transaction(
                    transaction,
                    crate::flexible_auth::DeferredFlexibleUser::ApiKey { user_id },
                )
                .await
                .map(|user| user.user_name),
            );
            Ok::<(), brz_mysql::MysqlError>(())
        })
        .await
        .unwrap();
    assert_eq!(completed.unwrap().unwrap(), "alice");

    let request_phase: Vec<String> = fixture
        .requests()
        .into_iter()
        .map(|query| query.sql)
        .filter(|sql| !sql.trim_start().starts_with("SET "))
        .collect();
    let begin = request_phase
        .iter()
        .rposition(|sql| sql.eq_ignore_ascii_case("BEGIN"))
        .expect("the request transaction begins");
    assert_eq!(begin + 3, request_phase.len(), "{request_phase:?}");
    assert!(
        request_phase[begin + 1].contains("WHERE users.id = 42"),
        "users reload continues the request transaction: {request_phase:?}"
    );
    assert!(
        request_phase
            .last()
            .is_some_and(|sql| sql.eq_ignore_ascii_case("COMMIT")),
        "the request transaction commits: {request_phase:?}"
    );
}

#[tokio::test]
async fn device_inference_preserves_the_model_actor_and_rejects_another_devices_key() {
    use crate::runtime_model_auth::{
        TransactionRuntimeModelUser, runtime_model_user_in_transaction,
    };
    use wegent_backend_persistence::transaction_outcome::{Completion, run};

    let proof = token_for(serde_json::json!({
        "execution":{"id":10,"project":"p","issue":"i","actor":8,"owner":7,
                     "device":"d","instance":"r","runner":1,"task":"t","claim":2},
        "model_kind_id":42,"model_user_id":8,"model_user_name":"actor"
    }));
    let token = format!("wec1.{proof}~wg-device");
    for key_owner in [7, 9] {
        let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start_results(move |sql| {
            if sql.contains("FROM api_keys") {
                (
                    api_key_sql_schema(),
                    vec![api_key_sql_row(key_owner, "personal")],
                )
            } else {
                let row = if sql.contains("actor") {
                    user_sql_row(8, "actor", 1)
                } else {
                    user_sql_row(key_owner, "device", 1)
                };
                (row.clone(), vec![row])
            }
        })
        .await;
        let principal = TransactionRuntimeModelUser::from_bearer(&config(), &token).unwrap();
        let result = run(
            &fixture.mysql,
            async |tx| {
                Ok(Completion::Rollback(
                    runtime_model_user_in_transaction(tx, principal).await?,
                ))
            },
            crate::http_compat::FastApiError::unhandled,
        )
        .await;
        if key_owner == 7 {
            let (user, model, _) = result.unwrap();
            assert_eq!((user.id, model), (8, Some(42)));
        } else {
            assert!(result.is_err());
        }
    }
}
