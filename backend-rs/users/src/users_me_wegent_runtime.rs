// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/users/me/wegent-runtime` — encrypted user information for a
//! Wegent task token (`app.api.endpoints.users.read_wegent_runtime_user`).
//!
//! The source reads the raw `Authorization` header
//! (`authorization: Optional[str] = Header(default=None)`) and treats it as a
//! task token: `extract_token_from_header` keeps only the credential of a
//! `Bearer <token>` pair, `verify_task_token` decodes a `type=task_token` JWT,
//! and any failure answers `401 {"detail": "Invalid Wegent token"}` with
//! `WWW-Authenticate: Bearer`. The active `users` row is then loaded by `id`
//! (`is_active IS true`); a missing row answers
//! `404 {"detail": "User not found"}`. The success body is
//! `WegentRuntimeUserResponse { user }`, where `user` is
//! `shared.utils.crypto.encrypt_sensitive_data_with_embedded_iv` of the JSON
//! payload `{"employee_id", "email", "name", "uid", "expire_at"}`.
//!
//! Serving this route from Rust lets the hybrid gateway stop answering the
//! recorded 502 `fallback upstream unavailable` for the Python fallback and
//! return the source's runtime-user response instead.
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use brz_http_server::{
    AuthFailure, AuthRequest, Authenticator, EphemeralBytesArena, IntoHttpError, Response,
    StatusCode,
};
use brz_mysql::Mysql;
use brz_mysql::MysqlService;
use serde::Serialize;
use std::sync::Arc;

use crate::auth::{AppAuthenticator, UserRow};
use crate::config::AuthConfig;
use crate::http_compat::FastApiError;

/// The `HTTPException(401)` detail for a rejected task token.
const INVALID_TOKEN_DETAIL: &str = "Invalid Wegent token";

/// `HTTPException(404)` detail when the token's user row is absent.
const USER_NOT_FOUND_DETAIL: &str = "User not found";

/// `USER_AES_KEY` default (`_get_embedded_iv_encryption_key`).
const DEFAULT_USER_AES_KEY: &str = "12345678901234567890123456789012";

/// AES block size, also the PKCS#7 block size and the embedded-IV length.
const BLOCK_SIZE: usize = 16;
const _: () = assert!(BLOCK_SIZE == 16, "embedded IV is one AES block");

/// The authenticated identity carried by the request's task token.
///
/// Only legacy task tokens require a persisted scope lookup.
pub struct WegentRuntimeTaskUser {
    legacy_task_id: Option<i64>,
    /// `token_info.user_id` (the `users.id` predicate).
    pub user_id: i64,
    /// `token_info.expire_at` (`payload["exp"]`, `0` when absent).
    pub expire_at: i64,
}

impl Authenticator<WegentRuntimeTaskUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: AuthRequest<'a>,
    ) -> Result<WegentRuntimeTaskUser, AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        verify_task_token(&self.state().auth, authorization)
            .ok_or_else(|| AuthFailure::invalid_credentials("Bearer"))
    }

    fn reject(
        &self,
        _request: AuthRequest<'_>,
        _failure: AuthFailure,
        arena: &EphemeralBytesArena,
    ) -> Response {
        FastApiError::unauthorized(INVALID_TOKEN_DETAIL).into_http_error(arena)
    }
}

/// GET /api/users/me/wegent-runtime.
#[brz_http_server::get("/api/users/me/wegent-runtime")]
async fn read_wegent_runtime_user(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(runtime_task_scope)] runtime_task_scope: &Arc<dyn crate::state::RuntimeTaskScope>,
    #[inject(user_profile)] user_profile: &Arc<dyn crate::user_profile::UserViewExtension>,
    #[auth] actor: WegentRuntimeTaskUser,
) -> Result<WegentRuntimeUserResponse, FastApiError> {
    check_runtime_scope(runtime_task_scope.as_ref(), &actor).await?;
    runtime_user_response(mysql, user_profile.as_ref(), &actor).await
}

async fn check_runtime_scope(
    scope: &dyn crate::state::RuntimeTaskScope,
    actor: &WegentRuntimeTaskUser,
) -> Result<(), FastApiError> {
    if let Some(task) = actor.legacy_task_id
        && scope
            .is_project_group(task, actor.user_id)
            .await
            .map_err(|_| FastApiError::unhandled())?
    {
        return Err(FastApiError::unauthorized(INVALID_TOKEN_DETAIL));
    }
    Ok(())
}

/// `WegentRuntimeUserResponse`: a single `user` field.
#[derive(Serialize)]
struct WegentRuntimeUserResponse {
    user: String,
}

/// The endpoint body after authentication: load the active user, build the
/// payload JSON, and encrypt it with an embedded IV.
async fn runtime_user_response(
    mysql: &impl Mysql,
    user_profile: &dyn crate::user_profile::UserViewExtension,
    actor: &WegentRuntimeTaskUser,
) -> Result<WegentRuntimeUserResponse, FastApiError> {
    // `db.query(User).filter(User.id == ..., User.is_active.is_(True)).first()`.
    let user: Option<UserRow> = mysql
        .fetch_optional(
            ACTIVE_USER_BY_ID.replacen('?', &actor.user_id.to_string(), 1),
            (),
        )
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let Some(user) = user else {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            USER_NOT_FOUND_DETAIL,
        ));
    };
    let fields = user_profile.runtime_user_payload_fields(&user);
    let payload = runtime_user_payload(&user, &fields, actor.expire_at);
    let encrypted = encrypt_sensitive_data_with_embedded_iv(&payload)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(WegentRuntimeUserResponse { user: encrypted })
}

/// The signed Boolean scope distinguishes an explicitly personal task from a
/// legacy token. A non-Boolean scope also needs the persisted task check.
#[derive(serde::Deserialize)]
struct RuntimeClaims {
    user_id: i64,
    task_id: Option<i64>,
    exp: Option<i64>,
    project_group_execution: Option<serde_json::Value>,
    device_manager_execution_id: Option<serde::de::IgnoredAny>,
    dispatch_id: Option<String>,
}

fn verify_task_token(
    config: &AuthConfig,
    authorization: Option<&str>,
) -> Option<WegentRuntimeTaskUser> {
    let token = wegent_identity::task_token::extract_token_from_header(authorization?)?;
    let keys = std::iter::once(&config.jwt_key).chain(&config.legacy_jwt_keys);
    let claims: RuntimeClaims = wegent_identity::jwt_compat::decode_task(
        token,
        keys.map(String::as_bytes),
        crate::auth::algorithm(config)?,
    )?;
    let scope = claims
        .project_group_execution
        .as_ref()
        .and_then(serde_json::Value::as_bool);
    if scope == Some(true)
        || claims.device_manager_execution_id.is_some()
        || claims
            .dispatch_id
            .as_deref()
            .is_some_and(|id| id.starts_with("collaboration-group:"))
    {
        return None;
    }
    Some(WegentRuntimeTaskUser {
        legacy_task_id: claims.task_id.filter(|id| scope.is_none() && *id > 0),
        user_id: claims.user_id,
        expire_at: claims.exp.unwrap_or_default(),
    })
}

/// The active user by id, mirroring the source SQLAlchemy rendering
/// (`WHERE users.id = ? AND users.is_active IS true`).
const ACTIVE_USER_BY_ID: &str = "SELECT users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at \n\
     FROM users \n\
     WHERE users.id = ? AND users.is_active IS true \n LIMIT 1";

/// The encrypted payload JSON (`json.dumps(payload, ensure_ascii=False)`).
///
/// The source dict order is `employee_id`, `email`, `name`, `uid`,
/// `expire_at`; `json.dumps` renders the default `", "` / `": "` separators,
/// so the plaintext is reproduced byte-for-byte before encryption. The
/// application extension supplies `employee_id`, `name`, and `uid`; `email`
/// stays the row's value with its `""` default.
fn runtime_user_payload(
    user: &UserRow,
    fields: &crate::user_profile::RuntimeUserPayloadFields,
    expire_at: i64,
) -> String {
    format!(
        "{{\"employee_id\": {}, \"email\": {}, \"name\": {}, \"uid\": {}, \"expire_at\": {}}}",
        json_string(&fields.employee_id),
        json_string(user.email.as_deref().unwrap_or("")),
        json_string(&fields.name),
        json_string(&fields.uid),
        expire_at,
    )
}

/// `json.dumps` for one string with `ensure_ascii=False` (raw UTF-8, no
/// `\uXXXX` escaping of non-ASCII).
fn json_string(value: &str) -> String {
    serde_json::to_string(value).expect("a &str always serializes")
}

/// The embedded-IV encryption key is misconfigured or the cipher rejected it;
/// the source raises and the request fails with a 500.
#[derive(Debug)]
struct CryptoConfigError;

/// `encrypt_sensitive_data_with_embedded_iv`: AES-CBC with PKCS#7 padding, a
/// fresh random 16-byte IV, and `base64(iv + ciphertext)`. `""` and `"***"`
/// pass through unchanged, matching `shared.utils.crypto`.
async fn encrypt_sensitive_data_with_embedded_iv(plain: &str) -> Result<String, CryptoConfigError> {
    if plain.is_empty() {
        return Ok(String::new());
    }
    if plain == "***" {
        return Ok("***".to_string());
    }
    let key = crate::config::env_or_dotenv("USER_AES_KEY")
        .map(|raw| parse_aes_key(&raw))
        .unwrap_or_else(|| Ok(DEFAULT_USER_AES_KEY.as_bytes().to_vec()))?;
    let encoded = {
        let mut iv = [0u8; BLOCK_SIZE];
        getrandom::getrandom(&mut iv).expect("the OS RNG always provides entropy");
        STANDARD.encode(iv)
    };
    let iv: [u8; BLOCK_SIZE] = STANDARD
        .decode(encoded)
        .map_err(|_| CryptoConfigError)?
        .try_into()
        .map_err(|_| CryptoConfigError)?;
    let mut out = Vec::with_capacity(BLOCK_SIZE + plain.len() + BLOCK_SIZE);
    out.extend_from_slice(&iv);
    out.extend_from_slice(&encrypt_cbc(&key, &iv, plain)?);
    Ok(STANDARD.encode(out))
}

/// `_parse_aes_key`: a `base64:` prefix decodes the remainder; anything else is
/// used as raw UTF-8 bytes.
fn parse_aes_key(key: &str) -> Result<Vec<u8>, CryptoConfigError> {
    match key.strip_prefix("base64:") {
        Some(encoded) => STANDARD.decode(encoded).map_err(|_| CryptoConfigError),
        None => Ok(key.as_bytes().to_vec()),
    }
}

/// `AES(key)` + `CBC(iv)` + PKCS#7: the variant follows the configured key
/// length, exactly as `cryptography`'s `algorithms.AES`.
fn encrypt_cbc(key: &[u8], iv: &[u8], plain: &str) -> Result<Vec<u8>, CryptoConfigError> {
    wegent_crypto::encrypt_cbc(key, iv, plain.as_bytes()).map_err(|_| CryptoConfigError)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::user_profile::UserViewExtension as _;
    use chrono::NaiveDate;
    use jsonwebtoken::{Algorithm, EncodingKey};
    use wegent_identity::task_token::extract_token_from_header;

    fn config() -> AuthConfig {
        AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        }
    }

    fn token_for(claims: serde_json::Value) -> String {
        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret("test-key".as_bytes());
        jsonwebtoken::encode(&header, &claims, &key).unwrap()
    }

    fn task_claims() -> serde_json::Value {
        serde_json::json!({
            "task_id": 0,
            "subtask_id": 0,
            "user_id": 301,
            "user_name": "example-user",
            "exp": 1893456000,
            "type": "task_token",
        })
    }

    fn user() -> UserRow {
        UserRow {
            id: 301,
            user_name: "example-user".to_string(),
            users_password_hash: "hash".to_string(),
            email: Some("example-user@example.invalid".to_string()),
            git_info: brz_mysql::Json(serde_json::json!(null).into()),
            is_active: 1,
            role: "user".to_string(),
            auth_source: "oidc".to_string(),
            preferences: "{}".to_string(),
            created_at: NaiveDate::from_ymd_opt(2025, 12, 19)
                .unwrap()
                .and_hms_opt(14, 32, 37)
                .unwrap(),
            updated_at: NaiveDate::from_ymd_opt(2026, 10, 14)
                .unwrap()
                .and_hms_opt(10, 9, 56)
                .unwrap(),
        }
    }

    #[test]
    fn extracts_the_bearer_credential_only_for_a_two_token_header() {
        assert_eq!(extract_token_from_header("Bearer abc.def"), Some("abc.def"));
        assert_eq!(extract_token_from_header("bearer  abc"), Some("abc"));
        assert_eq!(extract_token_from_header("Bearer"), None);
        assert_eq!(extract_token_from_header("Basic abc"), None);
        assert_eq!(extract_token_from_header("Bearer a b"), None);
        assert_eq!(extract_token_from_header(""), None);
    }

    #[test]
    fn accepts_a_task_token_and_carries_the_identity() {
        let token = token_for(task_claims());
        let header = format!("Bearer {token}");
        let actor = verify_task_token(&config(), Some(&header)).expect("valid task token");
        assert_eq!(actor.user_id, 301);
        assert_eq!(actor.expire_at, 1893456000);
    }

    #[tokio::test]
    async fn legacy_tasks_check_the_signed_owner_and_never_return_group_credentials() {
        struct Scope(bool);
        #[async_trait::async_trait]
        impl crate::state::RuntimeTaskScope for Scope {
            async fn is_project_group(
                &self,
                task: i64,
                owner: i64,
            ) -> brz_mysql::MysqlResult<bool> {
                assert_eq!((task, owner), (42, 301));
                Ok(self.0)
            }
        }
        let verify =
            |claims| verify_task_token(&config(), Some(&format!("Bearer {}", token_for(claims))));
        let mut claims = task_claims();
        check_runtime_scope(&Scope(true), &verify(claims.clone()).unwrap())
            .await
            .unwrap();
        claims["task_id"] = 42.into();
        let legacy = verify(claims.clone()).unwrap();
        check_runtime_scope(&Scope(false), &legacy).await.unwrap();
        let err = check_runtime_scope(&Scope(true), &legacy)
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::UNAUTHORIZED);
        claims["project_group_execution"] = "invalid".into();
        assert_eq!(verify(claims.clone()).unwrap().legacy_task_id, Some(42));
        claims["project_group_execution"] = false.into();
        check_runtime_scope(&Scope(true), &verify(claims.clone()).unwrap())
            .await
            .unwrap();
        for (name, value) in [
            ("project_group_execution", serde_json::json!(true)),
            ("dispatch_id", serde_json::json!("collaboration-group:test")),
            ("device_manager_execution_id", serde_json::json!(0)),
        ] {
            let mut forced = claims.clone();
            forced[name] = value;
            assert!(verify(forced).is_none());
        }
    }

    #[test]
    fn rejects_non_task_tokens_and_malformed_headers() {
        let mut session = task_claims();
        session["type"] = serde_json::json!("access");
        assert!(
            verify_task_token(&config(), Some(&format!("Bearer {}", token_for(session)))).is_none()
        );

        assert!(verify_task_token(&config(), None).is_none());
        assert!(verify_task_token(&config(), Some("Bearer")).is_none());
        assert!(verify_task_token(&config(), Some("Bearer not-a-jwt")).is_none());
    }

    #[test]
    fn rejects_a_missing_required_claim_and_a_wrong_signature() {
        let mut missing = task_claims();
        missing.as_object_mut().unwrap().remove("user_id");
        assert!(
            verify_task_token(&config(), Some(&format!("Bearer {}", token_for(missing)))).is_none()
        );

        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret(b"other-key");
        let forged = jsonwebtoken::encode(&header, &task_claims(), &key).unwrap();
        assert!(verify_task_token(&config(), Some(&format!("Bearer {forged}"))).is_none());
    }

    #[test]
    fn rejects_an_expired_task_token() {
        let mut claims = task_claims();
        claims["exp"] = serde_json::json!(1);
        assert!(
            verify_task_token(&config(), Some(&format!("Bearer {}", token_for(claims)))).is_none()
        );
    }

    #[test]
    fn payload_matches_the_source_json_dumps_rendering() {
        let fields =
            crate::user_profile::DefaultUserViewExtension.runtime_user_payload_fields(&user());
        let payload = runtime_user_payload(&user(), &fields, 1893456000);
        assert_eq!(
            payload,
            r#"{"employee_id": "", "email": "example-user@example.invalid", "name": "example-user", "uid": "301", "expire_at": 1893456000}"#
        );
    }

    #[test]
    fn payload_keeps_unicode_raw_with_an_empty_email_default() {
        let mut user = user();
        user.email = None;
        user.user_name = "示例用户".to_string();
        let fields =
            crate::user_profile::DefaultUserViewExtension.runtime_user_payload_fields(&user);
        let payload = runtime_user_payload(&user, &fields, 0);
        assert!(payload.contains(r#""email": """#), "{payload}");
        assert!(payload.contains(r#""name": "示例用户""#), "{payload}");
        assert!(payload.contains(r#""expire_at": 0"#), "{payload}");
    }

    #[test]
    fn payload_applies_extension_resolved_fields_over_the_public_defaults() {
        let fields = crate::user_profile::RuntimeUserPayloadFields {
            employee_id: "220750".to_string(),
            name: "刘彦生".to_string(),
            uid: "3853506976".to_string(),
        };
        let payload = runtime_user_payload(&user(), &fields, 0);
        assert!(payload.contains(r#""employee_id": "220750""#), "{payload}");
        assert!(payload.contains(r#""name": "刘彦生""#), "{payload}");
        assert!(payload.contains(r#""uid": "3853506976""#), "{payload}");
    }

    /// Recovers the plaintext from `base64(iv + ciphertext)`.
    fn decrypt_embedded_iv(key: &[u8], encoded: &str) -> String {
        use aes::Aes256;
        use cbc::Decryptor;
        use cbc::cipher::block_padding::Pkcs7;
        use cbc::cipher::{BlockDecryptMut, KeyIvInit};
        let raw = STANDARD.decode(encoded).unwrap();
        assert!(raw.len() > BLOCK_SIZE && raw.len().is_multiple_of(BLOCK_SIZE));
        let (iv, ciphertext) = raw.split_at(BLOCK_SIZE);
        let plain = Decryptor::<Aes256>::new_from_slices(key, iv)
            .unwrap()
            .decrypt_padded_vec_mut::<Pkcs7>(ciphertext)
            .unwrap();
        String::from_utf8(plain).unwrap()
    }

    #[tokio::test]
    async fn embedded_iv_encryption_round_trips_with_a_random_iv() {
        let key = DEFAULT_USER_AES_KEY.as_bytes();
        let first = encrypt_sensitive_data_with_embedded_iv("hello")
            .await
            .unwrap();
        let second = encrypt_sensitive_data_with_embedded_iv("hello")
            .await
            .unwrap();
        // Each normal response carries an independent random IV.
        assert_ne!(first, second);
        assert_eq!(decrypt_embedded_iv(key, &first), "hello");
        assert_eq!(decrypt_embedded_iv(key, &second), "hello");
    }

    #[tokio::test]
    async fn empty_and_masked_payloads_pass_through() {
        assert_eq!(
            encrypt_sensitive_data_with_embedded_iv("").await.unwrap(),
            ""
        );
        assert_eq!(
            encrypt_sensitive_data_with_embedded_iv("***")
                .await
                .unwrap(),
            "***"
        );
    }

    #[test]
    fn parses_raw_and_base64_prefixed_keys() {
        assert_eq!(parse_aes_key("short").unwrap(), b"short".to_vec());
        let encoded = STANDARD.encode([7u8; 32]);
        assert_eq!(
            parse_aes_key(&format!("base64:{encoded}")).unwrap(),
            vec![7u8; 32]
        );
    }

    #[test]
    fn response_serializes_as_a_single_user_field() {
        let body = crate::json_contract_tests::serialized(WegentRuntimeUserResponse {
            user: "ciphertext".to_string(),
        })
        .unwrap();
        assert_eq!(body, serde_json::json!({"user": "ciphertext"}));
    }

    #[test]
    fn unauthorized_reject_matches_the_source_detail() {
        let error = FastApiError::unauthorized(INVALID_TOKEN_DETAIL);
        assert_eq!(error.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(error.detail_message(), Some("Invalid Wegent token"));
    }
}
