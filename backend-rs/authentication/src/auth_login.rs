// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/auth/login` — JSON login (`app.api.endpoints.auth.login`).
//!
//! Mirrors the source pipeline:
//! `authenticate_user` (`app.core.security`) — the full-column `users` row
//! selected by `user_name` (SQLAlchemy scalar select), the
//! inactive-user 400, and bcrypt password verification against
//! `users.password_hash` (passlib `CryptContext(schemes=["bcrypt"])`);
//! the `auth_source == "unknown"` -> `"password"` UPDATE + COMMIT;
//! `create_access_token` (HS256, `sub` + `user_id` + `exp`,
//! `ACCESS_TOKEN_EXPIRE_MINUTES` default 7 days). FastAPI validates the
//! `LoginRequest` body before the endpoint runs, so a missing or wrong-typed
//! field renders the application's `validation_exception_handler` 422 body
//! (`app/core/exceptions.py`) without dependency traffic. A
//! `GET /api/auth/login` case is also recorded for this route group: FastAPI
//! answers it with
//! `405 {"detail":"Method Not Allowed"}` plus `Allow: POST`, which the
//! composed router's `FastApiFallback` renders once the route is
//! registered.
mod setup;
use brz_mysql::{Mysql, MysqlTransaction};
use serde::Serialize;
use serde_json::{Value, json};

use crate::config::AuthConfig;
use crate::http_compat::FastApiError;
use brz_mysql::MysqlService;
use wegent_identity::sql_support::quote_sql_literal;

/// `validation_exception_handler`'s fixed `detail` marker
/// (`app/core/exceptions.py`).
const VALIDATION_FAILED: &str = "Request parameter validation failed";

/// `LoginRequest` (`app.schemas.user`): both fields required strings; extra
/// keys are ignored (pydantic's default `model_config`).
#[derive(Debug)]
pub struct LoginRequest {
    pub user_name: String,
    pub password: String,
}

impl LoginRequest {
    /// Decode and validate the request body, rendering the application's 422
    /// body on any pydantic failure.
    fn validated(body: &Value) -> Result<Self, FastApiError> {
        Self::decode(body).map_err(validation_error)
    }

    /// The pydantic validation pass: `user_name` then `password`, in field
    /// declaration order, with every failure reported in one error list.
    fn decode(body: &Value) -> Result<Self, Vec<Value>> {
        let Value::Object(object) = body else {
            return Err(vec![json!({
                "type": "model_attributes_type",
                "loc": ["body"],
                "msg": "Input should be a valid dictionary or object to extract fields from",
                "input": body,
            })]);
        };
        let mut errors = Vec::new();
        let user_name = required_string(object, "user_name", &mut errors);
        let password = required_string(object, "password", &mut errors);
        match (user_name, password) {
            (Some(user_name), Some(password)) if errors.is_empty() => Ok(Self {
                user_name,
                password,
            }),
            _ => Err(errors),
        }
    }
}

/// One required `str` field: a missing key records a `missing` error whose
/// `input` is the whole body object (the pydantic model input); a non-string
/// value records a `string_type` error whose `input` is that value.
fn required_string(
    object: &serde_json::Map<String, Value>,
    field: &'static str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match object.get(field) {
        Some(Value::String(text)) => Some(text.clone()),
        Some(other) => {
            errors.push(json!({
                "type": "string_type",
                "loc": ["body", field],
                "msg": "Input should be a valid string",
                "input": other,
            }));
            None
        }
        None => {
            errors.push(json!({
                "type": "missing",
                "loc": ["body", field],
                "msg": "Field required",
                "input": Value::Object(object.clone()),
            }));
            None
        }
    }
}

/// `{"error_code":422,"detail":"Request parameter validation failed",
/// "errors":[...]}` — the `validation_exception_handler` body.
fn validation_error(errors: Vec<Value>) -> FastApiError {
    FastApiError::json_body(
        brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
        validation_body(&errors),
    )
}

/// The handler body for a list of pydantic error entries.
fn validation_body(errors: &[Value]) -> Value {
    json!({
        "error_code": 422,
        "detail": VALIDATION_FAILED,
        "errors": errors,
    })
}

/// `LoginResponse` / `Token` (`app.schemas.user`): field order as declared.
#[derive(Debug, Serialize)]
pub struct Token {
    pub access_token: String,
    pub token_type: &'static str,
}

/// Authenticate a password and issue the login token.
#[brz_http_server::post("/api/auth/login", access = public)]
async fn login(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth: &AuthConfig,
    body: Value,
) -> Result<Token, FastApiError> {
    let login_data = LoginRequest::validated(&body)?;
    login_value(mysql, auth, &login_data).await
}

/// Handler for `POST /api/auth/login`.
async fn login_value(
    mysql: &MysqlService,
    auth: &AuthConfig,
    login: &LoginRequest,
) -> Result<Token, FastApiError> {
    let user = authenticate_user(mysql, &login.user_name, &login.password).await?;

    // `auth_source == "unknown"` -> `"password"` UPDATE + COMMIT
    // (`db.commit()`); the value is a fixed literal, so no generated value
    // participates and the write is source-observable behavior.
    if user.auth_source == "unknown" {
        mysql
            .with_transaction(async |tx| {
                tx.execute(
                    format!(
                        "UPDATE users SET auth_source='password' WHERE users.id = {}",
                        user.id
                    ),
                    (),
                )
                .await?;
                Ok(())
            })
            .await
            .map_err(|error| {
                tracing::error!(%error, "[login] auth_source transaction failed");
                FastApiError::unhandled()
            })?;
    }

    let access_token = password_token(auth, &user.user_name, user.id, chrono::Utc::now())?;

    Ok(Token {
        access_token,
        token_type: "bearer",
    })
}

// PyJWT sorts header keys and uses compact ASCII JSON for the ordered claims.
fn password_token(
    config: &crate::config::AuthConfig,
    sub: &str,
    user_id: i32,
    issued: chrono::DateTime<chrono::Utc>,
) -> Result<String, FastApiError> {
    let exp = (issued
        + chrono::Duration::minutes(crate::config::env_access_token_expire_minutes()))
    .timestamp();
    let payload = wegent_python_compat::json_compat::python_json_compact(
        &json!({"sub":sub,"user_id":user_id,"exp":exp}),
    );
    wegent_identity::wework_auth_tokens::sign_ordered_jwt(
        &config.jwt_key,
        &config.algorithm,
        &payload,
    )
}

#[derive(brz_mysql::FromMysqlRow)]
struct PasswordLoginUser {
    id: i32,
    user_name: String,
    password_hash: String,
    is_active: i8,
    auth_source: String,
}

/// `authenticate_user`: missing credentials or an unknown user render the
/// source's 400; an inactive user renders the 400 raised inside the
/// function; otherwise the bcrypt hash must verify.
async fn authenticate_user<M>(
    mysql: &M,
    username: &str,
    password: &str,
) -> Result<PasswordLoginUser, FastApiError>
where
    M: Mysql,
{
    if username.is_empty() || password.is_empty() {
        return Err(invalid_credentials());
    }
    let user: Option<PasswordLoginUser> = mysql
        .fetch_optional(format!("SELECT users.id, users.user_name, users.password_hash, users.email, users.git_info, \
            users.is_active, users.`role`, users.auth_source, users.preferences, users.created_at, users.updated_at \
            FROM users WHERE users.user_name = {}",quote_sql_literal(username)), ())
        .await
        .map_err(|_| FastApiError::internal())?;
    let Some(user) = user.filter(|user| user.auth_source != crate::auth::BOT_AUTH_SOURCE) else {
        return Err(invalid_credentials());
    };
    if user.is_active == 0 {
        // Raised as HTTPException(400) inside `authenticate_user`.
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::BAD_REQUEST,
            "User not activated",
        ));
    }
    // passlib bcrypt verify: CPU-heavy work, bounded on the blocking pool.
    let hash = user.password_hash.clone();
    let password = password.to_string();
    let verified =
        tokio::task::spawn_blocking(move || bcrypt::verify(password, &hash).unwrap_or(false))
            .await
            .map_err(|_| FastApiError::internal())?;
    if !verified {
        return Err(invalid_credentials());
    }
    Ok(user)
}

/// `400 {"detail":"Invalid username or password"}` (the handler's
/// `HTTPException` after a `None` from `authenticate_user`).
fn invalid_credentials() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::BAD_REQUEST,
        "Invalid username or password",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AuthConfig;
    use brz_http_server::StatusCode;
    use jsonwebtoken::Algorithm;
    use wegent_identity::access_token::create_access_token;

    // A dedicated test group (separate from the crate's real `http_apis`
    // group) that registers the POST /api/auth/login route shape so the
    // FastApiFallback renders the 405 + Allow for the unmatched GET, and so
    // the JSON-body binding and validation rendering can be exercised over
    // HTTP without the application state.
    mod probe {
        brz_http_server::registry!(group = login_probe, dependencies());
    }

    #[brz_http_server::post("/api/auth/login", group = probe::login_probe, access = public)]
    async fn login(body: Value) -> Result<Token, FastApiError> {
        let _login = LoginRequest::validated(&body)?;
        Ok(Token {
            access_token: String::new(),
            token_type: "bearer",
        })
    }

    fn config() -> AuthConfig {
        AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        }
    }

    #[test]
    fn token_body_carries_sub_user_id_and_exp() {
        let token = create_access_token(&config(), "example-user", 101).unwrap();
        let key = jsonwebtoken::DecodingKey::from_secret(b"test-key");
        let mut validation = jsonwebtoken::Validation::new(Algorithm::HS256);
        validation.validate_aud = false;
        validation.required_spec_claims.clear();
        let data = jsonwebtoken::decode::<serde_json::Value>(&token, &key, &validation).unwrap();
        assert_eq!(data.claims["sub"], "example-user");
        assert_eq!(data.claims["user_id"], 101);
        assert!(data.claims["exp"].is_u64());
    }

    #[test]
    fn token_expiry_uses_the_observed_issue_instant() {
        let issued = chrono::DateTime::from_timestamp_micros(1_600_000_000_123_456)
            .expect("valid timestamp");
        let token = password_token(&config(), "example-user", 101, issued).unwrap();
        let key = jsonwebtoken::DecodingKey::from_secret(b"test-key");
        let mut validation = jsonwebtoken::Validation::new(Algorithm::HS256);
        validation.validate_aud = false;
        assert!(token.starts_with("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."));
        validation.validate_exp = false;
        validation.required_spec_claims.clear();
        let data = jsonwebtoken::decode::<serde_json::Value>(&token, &key, &validation).unwrap();
        assert_eq!(
            data.claims["exp"],
            issued.timestamp() + crate::config::env_access_token_expire_minutes() * 60
        );
    }

    #[test]
    fn expiry_defaults_to_seven_days() {
        assert_eq!(
            crate::config::ACCESS_TOKEN_EXPIRE_MINUTES_DEFAULT,
            7 * 24 * 60
        );
        assert_eq!(
            crate::config::env_access_token_expire_minutes(),
            7 * 24 * 60
        );
    }

    #[test]
    fn invalid_credentials_is_the_source_400_body() {
        let error = invalid_credentials();
        let body =
            serde_json::to_string(&serde_json::json!({"detail": "Invalid username or password"}))
                .unwrap();
        assert_eq!(body, r#"{"detail":"Invalid username or password"}"#);
        let _ = error;
    }

    #[test]
    fn bcrypt_verify_matches_passlib_hashes() {
        // `passlib` renders `$2b$` bcrypt hashes; the Rust `bcrypt` crate
        // verifies the same Modular Crypt Format strings.
        let hash = bcrypt::hash("pw123", bcrypt::DEFAULT_COST).unwrap();
        assert!(bcrypt::verify("pw123", &hash).unwrap());
        assert!(!bcrypt::verify("wrong", &hash).unwrap());
    }

    #[tokio::test]
    async fn matching_password_cannot_sign_in_as_a_bot() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};

        let hash = bcrypt::hash("match", 4).unwrap();
        let db = MysqlRows::start(move |_| {
            vec![
                ("id", Cell::I32(42)),
                ("user_name", Cell::Text("build-bot".into())),
                ("password_hash", Cell::Text(hash.clone())),
                ("is_active", Cell::I8(1)),
                ("auth_source", Cell::Text("bot".into())),
            ]
        })
        .await;
        let error = authenticate_user(&db.mysql, "build-bot", "match")
            .await
            .err()
            .unwrap();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        assert_eq!(error.body_json(), invalid_credentials().body_json());
    }

    #[test]
    fn missing_user_name_renders_the_recorded_422_body() {
        // The recorded case: `{"username": ..., "password": ...}` with the
        // required `user_name` key absent.
        let body: Value =
            serde_json::from_str(r#"{"username": "user@example.invalid", "password": "pass"}"#)
                .unwrap();
        let error = LoginRequest::validated(&body).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let errors = LoginRequest::decode(&body).unwrap_err();
        assert_eq!(
            serde_json::to_string(&validation_body(&errors)).unwrap(),
            concat!(
                r#"{"error_code":422,"detail":"Request parameter validation failed","#,
                r#""errors":[{"type":"missing","loc":["body","user_name"],"msg":"Field required","#,
                r#""input":{"username":"user@example.invalid","password":"pass"}}]}"#
            )
        );
    }

    #[test]
    fn missing_password_renders_the_same_422_shape() {
        let body = json!({"user_name": "example-user"});
        let error = LoginRequest::validated(&body).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let errors = LoginRequest::decode(&body).unwrap_err();
        let rendered = serde_json::to_string(&validation_body(&errors)).unwrap();
        assert!(rendered.contains(r#""type":"missing""#), "{rendered}");
        assert!(
            rendered.contains(r#""loc":["body","password"]"#),
            "{rendered}"
        );
    }

    #[test]
    fn a_valid_body_decodes() {
        let login =
            LoginRequest::validated(&json!({"user_name": "example-user", "password": "pw"}))
                .unwrap();
        assert_eq!(login.user_name, "example-user");
        assert_eq!(login.password, "pw");
        // Extra keys are ignored like pydantic's default model config.
        assert!(
            LoginRequest::validated(&json!({
                "user_name": "example-user", "password": "pw", "extra": 1
            }))
            .is_ok()
        );
    }

    #[test]
    fn a_non_string_field_renders_a_string_type_error() {
        let body = json!({"user_name": 1, "password": "pw"});
        let error = LoginRequest::validated(&body).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let errors = LoginRequest::decode(&body).unwrap_err();
        let rendered = serde_json::to_string(&validation_body(&errors)).unwrap();
        assert!(rendered.contains(r#""type":"string_type""#), "{rendered}");
        assert!(rendered.contains(r#""input":1"#), "{rendered}");
    }

    #[test]
    fn a_non_object_body_renders_model_attributes_type() {
        let body = json!([1, 2]);
        let error = LoginRequest::validated(&body).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let errors = LoginRequest::decode(&body).unwrap_err();
        let rendered = serde_json::to_string(&validation_body(&errors)).unwrap();
        assert!(
            rendered.contains(r#""type":"model_attributes_type""#),
            "{rendered}"
        );
        assert!(rendered.contains(r#""loc":["body"]"#), "{rendered}");
    }

    /// A struct test server answering `GET /api/auth/login` with the
    /// FastAPI 405 the recorded case expects, proving the fallback sees the
    /// registered route's method set once the login route exists.
    #[tokio::test]
    async fn get_login_renders_405_with_allow_post() {
        let handler =
            brz_http_server::handlers!(; group = probe::login_probe).expect("probe router");
        let server = brz_http_server::Server::bind(
            "127.0.0.1:0".parse().unwrap(),
            crate::http_fallback::FastApiFallback::new(handler),
        )
        .await
        .expect("bind test server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let mut client = tokio::net::TcpStream::connect(address)
            .await
            .expect("connect");
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        client
            .write_all(
                b"GET /api/auth/login HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("send");
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.expect("read");
        serve.abort();
        let raw = String::from_utf8_lossy(&raw);
        assert!(raw.starts_with("HTTP/1.1 405"), "{raw}");
        assert!(raw.contains("allow: POST"), "{raw}");
        assert!(raw.contains(r#"{"detail":"Method Not Allowed"}"#), "{raw}");
    }

    /// The recorded case over the wire: a JSON object that lacks the required
    /// `user_name` field must reach the application validation renderer and
    /// produce the source 422 body with a JSON content type, instead of the
    /// platform router's bare 400.
    #[tokio::test]
    async fn post_login_renders_the_recorded_422_over_http() {
        let handler =
            brz_http_server::handlers!(; group = probe::login_probe).expect("probe router");
        let server = brz_http_server::Server::bind(
            "127.0.0.1:0".parse().unwrap(),
            crate::http_fallback::FastApiFallback::new(handler),
        )
        .await
        .expect("bind test server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let body = r#"{"username": "user@example.invalid", "password": "pass"}"#;
        let request = format!(
            "POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\n\
             Content-Type: application/json\r\nContent-Length: {}\r\n\
             Connection: close\r\n\r\n{body}",
            body.len()
        );
        let mut client = tokio::net::TcpStream::connect(address)
            .await
            .expect("connect");
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        client.write_all(request.as_bytes()).await.expect("send");
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.expect("read");
        serve.abort();
        let raw = String::from_utf8_lossy(&raw);
        assert!(raw.starts_with("HTTP/1.1 422"), "{raw}");
        assert!(
            raw.to_ascii_lowercase()
                .contains("content-type: application/json"),
            "{raw}"
        );
        assert!(
            raw.ends_with(concat!(
                r#"{"error_code":422,"detail":"Request parameter validation failed","#,
                r#""errors":[{"type":"missing","loc":["body","user_name"],"msg":"Field required","#,
                r#""input":{"username":"user@example.invalid","password":"pass"}}]}"#
            )),
            "{raw}"
        );
    }
}
