// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! JWT session verification and user lookup.
//!
//! Mirrors `app.core.security.get_current_user`: decode the bearer token
//! (`app.core.jwt_compat.decode_jose_jwt` with the active then legacy signing
//! keys, `app.core.session_token.is_user_session_payload`), then load the user
//! row and reject missing or inactive users with `401 {"detail": ...}`.
use brz_mysql::{FromMysqlRow, Json};
use jsonwebtoken::Algorithm;
use serde::Deserialize;
use std::ops::Deref;
use std::sync::Arc;

#[path = "impersonation.rs"]
mod impersonation;
pub use impersonation::{
    AccountSession, BOT_AUTH_SOURCE, DirectAccountSession, SessionIdentity, authorized_target,
    session_identity_by_claims, session_user_by_claims,
};

use crate::AuthServices;
use crate::config::AuthConfig;

/// Process-wide authentication backend used by every exported route group.
///
/// The backend owns only authentication dependencies so individual principal
/// implementations can select the exact credential and lookup behavior they
/// need without threading `Authorization` through business handlers.
#[derive(Clone)]
pub struct AppAuthenticator {
    state: Arc<AuthServices>,
}

impl AppAuthenticator {
    #[must_use]
    pub fn new(state: Arc<AuthServices>) -> Self {
        Self { state }
    }

    /// Narrow dependencies for application-specific principal implementations.
    #[must_use]
    pub fn state(&self) -> &AuthServices {
        &self.state
    }
}

/// The standard active user-session principal.
#[derive(Debug)]
pub struct SessionUser(pub UserRow);

/// An active account authenticated by a session or a personal device API key.
/// Only endpoints used directly by an Executor should select this principal.
#[derive(Debug)]
pub struct RuntimeAccount {
    user: UserRow,
    pub via_device_key: bool,
}

const INVALID_RUNTIME_API_KEY: &str = "Wegent-Runtime-Invalid-Api-Key";

impl From<SessionUser> for RuntimeAccount {
    fn from(session: SessionUser) -> Self {
        Self {
            user: session.0,
            via_device_key: false,
        }
    }
}

impl Deref for RuntimeAccount {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.user
    }
}

impl brz_http_server::Authenticator<RuntimeAccount> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<RuntimeAccount, brz_http_server::AuthFailure> {
        authenticate_runtime_account(self, request, true).await
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a RuntimeAccount,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.user_name)
    }

    fn reject(
        &self,
        request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;
        if matches!(
            failure,
            brz_http_server::AuthFailure::InvalidCredentials {
                challenge: INVALID_RUNTIME_API_KEY,
            }
        ) {
            return crate::http_compat::FastApiError::unauthorized("Invalid or expired API key")
                .into_http_error(arena);
        }
        <Self as brz_http_server::Authenticator<SessionUser>>::reject(self, request, failure, arena)
    }
}

/// An active account authenticated by a user session or a personal device API
/// key resolved without the `last_used_at` bookkeeping write.
///
/// Mirrors `app.core.security.get_runtime_account`, which calls
/// `verify_api_key(db, token, update_last_used_at=False)`: only the personal
/// key read and its owner read run, with no UPDATE, commit, or reloads. Use it
/// for routes whose source dependency is `get_runtime_account`.
#[derive(Debug)]
pub struct ReadOnlyRuntimeAccount(RuntimeAccount);

impl ReadOnlyRuntimeAccount {
    pub fn via_device_key(&self) -> bool {
        self.0.via_device_key
    }
}

impl Deref for ReadOnlyRuntimeAccount {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl brz_http_server::Authenticator<ReadOnlyRuntimeAccount> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<ReadOnlyRuntimeAccount, brz_http_server::AuthFailure> {
        authenticate_runtime_account(self, request, false)
            .await
            .map(ReadOnlyRuntimeAccount)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a ReadOnlyRuntimeAccount,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.user_name)
    }

    fn reject(
        &self,
        request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        <Self as brz_http_server::Authenticator<RuntimeAccount>>::reject(
            self, request, failure, arena,
        )
    }
}

/// Shared runtime-account authentication for principals that differ only in
/// whether the personal-key lookup writes `last_used_at`.
async fn authenticate_runtime_account(
    authenticator: &AppAuthenticator,
    request: brz_http_server::AuthRequest<'_>,
    update_last_used_at: bool,
) -> Result<RuntimeAccount, brz_http_server::AuthFailure> {
    let authorization = request
        .header("authorization")
        .and_then(|value| std::str::from_utf8(value).ok());
    let Some(key) = bearer_credential(authorization).filter(|key| key.starts_with("wg-")) else {
        return <AppAuthenticator as brz_http_server::Authenticator<SessionUser>>::authenticate(
            authenticator,
            request,
        )
        .await
        .map(RuntimeAccount::from);
    };
    let resolved = if update_last_used_at {
        crate::flexible_auth::verify_api_key(&authenticator.state.mysql, key).await
    } else {
        crate::flexible_auth::verify_personal_api_key_read_only(&authenticator.state.mysql, key)
            .await
    };
    let user = resolved
        .map_err(|error| {
            tracing::error!(%error, "runtime API key lookup failed");
            brz_http_server::AuthFailure::Internal
        })?
        .ok_or_else(|| {
            brz_http_server::AuthFailure::invalid_credentials(INVALID_RUNTIME_API_KEY)
        })?;
    Ok(RuntimeAccount {
        user,
        via_device_key: true,
    })
}

/// Session principal for endpoints whose source `get_current_user` shares the
/// request-scoped SQLAlchemy session with the endpoint body.
///
/// FastAPI caches `Depends(get_db)` per request, so `get_current_user`'s
/// `db.query(User)` is the *same* session transaction as the endpoint's own
/// reads and writes: the user row is loaded on the transaction's connection
/// before the first business statement. [`SessionUser`] resolves that row on a
/// pooled connection before the handler, which splits the one Source
/// transaction across two sockets. This principal verifies the bearer token
/// only; the handler completes the lookup with
/// [`session_user_in_transaction`] on its own transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransactionSessionUser {
    user_name: String,
    user_id: Option<i32>,
    actor_id: Option<i32>,
}

/// Session principal for endpoints whose source optional dependency treats
/// every absent or invalid credential as anonymous.
pub struct OptionalSessionUser(pub UserRow);

impl Deref for OptionalSessionUser {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl brz_http_server::Authenticator<OptionalSessionUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<OptionalSessionUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        get_current_user(&self.state.auth, &self.state.mysql, authorization)
            .await
            .map(OptionalSessionUser)
            .map_err(|_| brz_http_server::AuthFailure::missing_credentials("Bearer"))
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a OptionalSessionUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }
}

impl Deref for SessionUser {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

const USER_NOT_ACTIVATED: &str = "Wegent-User-Not-Activated";
const NOT_AUTHENTICATED: &str = "Wegent-Not-Authenticated";

impl brz_http_server::Authenticator<SessionUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<SessionUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        get_current_user(&self.state.auth, &self.state.mysql, authorization)
            .await
            .map(SessionUser)
            .map_err(session_auth_failure)
    }

    fn api_log_id<'a>(&'a self, principal: &'a SessionUser) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;

        session_rejection(failure).into_http_error(arena)
    }
}

impl brz_http_server::Authenticator<TransactionSessionUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<TransactionSessionUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let claims = impersonation::verified_claims(&self.state.auth, authorization)
            .map_err(session_auth_failure)?;
        TransactionSessionUser::from_claims(&claims).map_err(session_auth_failure)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a TransactionSessionUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;

        session_rejection(failure).into_http_error(arena)
    }
}

/// The source detail for a rejected session authentication.
///
/// `AuthFailure` carries only a challenge string, so the distinct outcomes are
/// tagged with the module's challenge constants and recovered here.
pub fn session_auth_detail(failure: brz_http_server::AuthFailure) -> &'static str {
    match failure {
        brz_http_server::AuthFailure::MissingCredentials {
            challenge: NOT_AUTHENTICATED,
        } => "Not authenticated",
        brz_http_server::AuthFailure::InvalidCredentials {
            challenge: USER_NOT_ACTIVATED,
        } => "User not activated",
        _ => "Could not validate credentials",
    }
}

/// The admin principal: a valid session user whose role is `admin`.
///
/// The source `get_admin_user` runs after `get_current_user`; a session that
/// is not an administrator is rejected with `403`. Authentication failures
/// keep the standard session 401 mapping.
pub struct AdminUser(pub UserRow);

/// The challenge marker that distinguishes the admin rejection from a session
/// authentication failure inside `reject`.
const ADMIN_REQUIRED: &str = "Wegent-Admin-Required";

impl brz_http_server::Authenticator<AdminUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<AdminUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let user = get_current_user(&self.state().auth, &self.state().mysql, authorization)
            .await
            .map_err(session_auth_failure)?;
        if user.role != "admin" {
            return Err(brz_http_server::AuthFailure::invalid_credentials(
                ADMIN_REQUIRED,
            ));
        }
        Ok(AdminUser(user))
    }

    fn api_log_id<'a>(&'a self, principal: &'a AdminUser) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;
        use wegent_http_compat::FastApiError;

        // `get_admin_user` raises `403 {"detail": "Permission denied. Admin
        // access required."}`; every session-level failure keeps the standard
        // 401 detail.
        if matches!(
            failure,
            brz_http_server::AuthFailure::InvalidCredentials {
                challenge: ADMIN_REQUIRED
            }
        ) {
            return FastApiError::forbidden("Permission denied. Admin access required.")
                .into_http_error(arena);
        }
        FastApiError::unauthorized(session_auth_detail(failure)).into_http_error(arena)
    }
}

/// Map a `get_current_user` failure to the SDK failure that carries it.
pub fn session_auth_failure(failure: AuthFailure) -> brz_http_server::AuthFailure {
    match failure {
        AuthFailure::NotAuthenticated => {
            brz_http_server::AuthFailure::missing_credentials(NOT_AUTHENTICATED)
        }
        AuthFailure::InvalidCredentials => {
            brz_http_server::AuthFailure::invalid_credentials("Bearer")
        }
        AuthFailure::UserNotActivated => {
            brz_http_server::AuthFailure::invalid_credentials(USER_NOT_ACTIVATED)
        }
        AuthFailure::Dependency => brz_http_server::AuthFailure::Internal,
    }
}

/// JWT claims carried by a user-session token.
///
/// Shared across authentication paths. Scope uses Python truthiness and
/// NumericDate claims are checked before typed deserialization.
#[derive(Debug, Deserialize)]
pub struct SessionClaims {
    #[serde(default)]
    pub user_id: Option<serde_json::Value>,
    #[serde(default)]
    pub act: Option<impersonation::Actor>,
    pub sub: Option<String>,
    #[serde(default)]
    pub scope: Option<serde_json::Value>,
    #[serde(default)]
    pub token_use: Option<String>,
    /// Validated with Python integer coercion before deserialization.
    #[serde(default)]
    pub exp: Option<serde_json::Value>,
}

impl SessionClaims {
    /// Keep delegated tokens distinct from credentials accepted by legacy services.
    pub fn is_user_session_payload(&self) -> bool {
        !self
            .scope
            .as_ref()
            .is_some_and(brz_json::adapters::python_truthy)
            && match (self.token_use.as_deref(), &self.act) {
                (None | Some(WEWORK_ACCESS_TOKEN_USE), None) => true,
                (Some(IMPERSONATION_TOKEN_USE), Some(actor)) => {
                    !actor.sub.is_empty()
                        && self.user_id.as_ref().is_some_and(serde_json::Value::is_i64)
                        && self.exp.as_ref().is_some_and(serde_json::Value::is_i64)
                }
                _ => false,
            }
    }

    /// The non-empty `sub` when this is a user-session payload.
    pub fn username(&self) -> Option<String> {
        if !self.is_user_session_payload() {
            return None;
        }
        self.sub.clone().filter(|sub| !sub.is_empty())
    }
}

/// `WEWORK_ACCESS_TOKEN_USE` (`app.core.session_token`).
pub const WEWORK_ACCESS_TOKEN_USE: &str = "wework_access";
pub const IMPERSONATION_TOKEN_USE: &str = "impersonation";

/// Decode keys derived from the active key and legacy decode-only keys.
pub(crate) fn decoding_keys(config: &AuthConfig) -> Vec<Vec<u8>> {
    let mut keys = vec![config.jwt_key.as_bytes().to_vec()];
    for key in &config.legacy_jwt_keys {
        if !keys.iter().any(|existing| existing == key.as_bytes()) {
            keys.push(key.as_bytes().to_vec());
        }
    }
    keys
}

/// Algorithm from settings (`HS256`).
pub fn algorithm(config: &AuthConfig) -> Option<Algorithm> {
    match config.algorithm.as_str() {
        "HS256" => Some(Algorithm::HS256),
        "HS384" => Some(Algorithm::HS384),
        "HS512" => Some(Algorithm::HS512),
        _ => None,
    }
}

/// `extract_authorization_token`: case-insensitive Bearer credential or the
/// plain header value.
pub fn extract_authorization_token(authorization: Option<&str>) -> String {
    let Some(header) = authorization else {
        return String::new();
    };
    if let Some((scheme, token)) = header.split_once(' ')
        && scheme.eq_ignore_ascii_case("bearer")
    {
        return token.trim().to_string();
    }
    header.trim().to_string()
}

/// `verify_token` with key rotation: try the active key, then legacy keys.
pub fn verify_token(config: &AuthConfig, token: &str) -> Result<String, AuthFailure> {
    // Username-only callers cannot enforce current delegation authority.
    decode_session_claims(config, token)
        .filter(|claims| claims.act.is_none())
        .and_then(|claims| claims.username())
        .ok_or(AuthFailure::InvalidCredentials)
}

/// Shared claim verification for standard and flexible session dependencies.
pub fn decode_session_claims(config: &AuthConfig, token: &str) -> Option<SessionClaims> {
    crate::jwt_compat::decode_jose(token, decoding_keys(config), algorithm(config)?)
}

/// Database user row (`users` table) for authentication.
///
/// The projection mirrors the source SQLAlchemy `db.query(User)` column list
/// exactly (all mapped columns, aliased `<table>_<column>`), so the
/// prepared statement matches the recorded exchange for replay. Only `id`
/// and `is_active` are consumed by the devices endpoint. The result columns
/// carry the `users_<column>` aliases, so every field is renamed.
#[derive(Debug)]
pub struct UserRow {
    pub id: i32,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub user_name: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub users_password_hash: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub email: Option<String>,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub git_info: Json<brz_json::OpaqueJson>,
    pub is_active: i8,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub role: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub auth_source: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub preferences: String,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub created_at: chrono::NaiveDateTime,
    #[allow(dead_code, reason = "selected to match source column list")]
    pub updated_at: chrono::NaiveDateTime,
}

impl FromMysqlRow for UserRow {
    fn from_mysql_row(row: brz_mysql::MysqlRow) -> brz_mysql::MysqlResult<Self> {
        Ok(Self {
            id: row.get_required("users_id")?,
            user_name: row.get_required("users_user_name")?,
            users_password_hash: row.get_required("users_password_hash")?,
            email: row.get("users_email")?,
            // Accounts without Git credentials can store SQL NULL or JSON null.
            git_info: row.get("users_git_info")?.unwrap_or_else(|| {
                Json(brz_json::OpaqueJson::from_serializable(brz_json::JsonNull))
            }),
            is_active: row.get_required("users_is_active")?,
            role: row.get_required("users_role")?,
            auth_source: row.get_required("users_auth_source")?,
            preferences: row.get_required("users_preferences")?,
            created_at: row.get_required("users_created_at")?,
            updated_at: row.get_required("users_updated_at")?,
        })
    }
}

/// The source `db.query(User).filter(User.user_name == username).first()`
/// statement: every mapped column, aliased `users_<column>` like SQLAlchemy's
/// labeled query rendering.
pub const USER_BY_NAME_QUERY: &str = "SELECT users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at \
     FROM users \
     WHERE users.user_name = ? \
     LIMIT 1";

/// The text-protocol form of the same by-name lookup that `get_current_user`
/// and `session_user_in_transaction` issue.
///
/// The source renders `User.user_name == username` through pymysql, which
/// inlines the request value and sends one `COM_QUERY`. Building the literal
/// here selects the text protocol (one statement, no placeholders, no bound
/// arguments) and reproduces the source line layout exactly, including the
/// ` \n` separators and the leading space of ` LIMIT 1`. [`USER_BY_NAME_QUERY`]
/// stays prepared for callers outside this recorded exchange.
pub fn user_by_name_text_query(user_name: &str) -> String {
    format!(
        "SELECT users.id AS users_id, users.user_name AS users_user_name, users.password_hash AS users_password_hash, users.email AS users_email, users.git_info AS users_git_info, users.is_active AS users_is_active, users.`role` AS users_role, users.auth_source AS users_auth_source, users.preferences AS users_preferences, users.created_at AS users_created_at, users.updated_at AS users_updated_at \nFROM users \nWHERE users.user_name = {} \n LIMIT 1",
        quote_literal(user_name)
    )
}

/// `quote_literal`: pymysql single-quoted string escaping for the request
/// value the source renders inline. Iterates characters so multi-byte UTF-8
/// stays intact.
pub fn quote_literal(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for character in value.chars() {
        match character {
            '\'' => out.push_str("\\'"),
            '\\' => out.push_str("\\\\"),
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{1a}' => out.push_str("\\Z"),
            other => out.push(other),
        }
    }
    out.push('\'');
    out
}

/// The bearer credential accepted by the source `oauth2_scheme`.
///
/// FastAPI's `OAuth2PasswordBearer.__call__` splits the header with
/// `get_authorization_scheme_param` and keeps the credential only when the
/// first word is `Bearer`, case-insensitively. A missing header, an empty
/// header, or any other scheme never reaches `get_current_user`: the scheme
/// itself answers `401 {"detail": "Not authenticated"}`. An empty `Bearer`
/// credential still reaches verification and fails there.
pub fn bearer_credential(authorization: Option<&str>) -> Option<&str> {
    let header = authorization?;
    let (scheme, token) = header.split_once(' ').unwrap_or((header, ""));
    scheme.eq_ignore_ascii_case("bearer").then_some(token)
}

/// `get_current_user`: verify the bearer token and load the active user.
///
/// Returns `Err(reason)` where the reason selects the source-compatible
/// 401 response detail (`Not authenticated`, `Could not validate credentials`,
/// or `User not activated`).
pub async fn get_current_user<M>(
    config: &AuthConfig,
    mysql: &M,
    authorization: Option<&str>,
) -> Result<UserRow, AuthFailure>
where
    M: brz_mysql::Mysql,
{
    AccountSession::<false>::load(config, mysql, authorization)
        .await
        .map(|session| session.0)
}

pub async fn active_user_by_name<M: brz_mysql::Mysql>(
    mysql: &M,
    user_name: &str,
) -> Result<UserRow, AuthFailure> {
    let user: Option<UserRow> = mysql
        .fetch_optional(user_by_name_text_query(user_name), ())
        .await
        .map_err(user_lookup_failure)?;
    select_active_user(user)
}

/// The credential half of `get_current_user`: the Bearer token must decode to
/// a non-empty user-session `sub`.
pub fn verify_session_token(
    config: &AuthConfig,
    authorization: Option<&str>,
) -> Result<String, AuthFailure> {
    let Some(token) = bearer_credential(authorization) else {
        return Err(AuthFailure::NotAuthenticated);
    };
    verify_token(config, token)
}

/// The lookup half of `get_current_user`, run on a writer transaction for
/// endpoints whose source shares `Depends(get_db)` with the endpoint body.
pub async fn session_user_in_transaction<T: brz_mysql::MysqlTransaction>(
    transaction: &mut T,
    session: &TransactionSessionUser,
) -> Result<UserRow, AuthFailure> {
    select_active_user(
        session
            .lookup_in(transaction)
            .await
            .map_err(user_lookup_failure)?,
    )
}

/// A non-login lookup for verified model grants and stored project requesters.
pub async fn user_by_name_in_transaction<T>(
    transaction: &mut T,
    user_name: &str,
) -> Result<UserRow, AuthFailure>
where
    T: brz_mysql::MysqlTransaction,
{
    let user: Option<UserRow> = transaction
        .fetch_optional(user_by_name_text_query(user_name), ())
        .await
        .map_err(user_lookup_failure)?;
    select_active_user(user)
}

/// `get_current_user`'s missing or inactive user rejection.
pub(crate) fn select_active_user(user: Option<UserRow>) -> Result<UserRow, AuthFailure> {
    match user {
        None => Err(AuthFailure::InvalidCredentials),
        Some(user) if user.is_active == 0 => Err(AuthFailure::UserNotActivated),
        Some(user) => Ok(user),
    }
}

/// Render a deferred session lookup failure exactly like
/// [`AppAuthenticator`]'s `reject` path.
pub fn session_auth_error(failure: AuthFailure) -> crate::http_compat::FastApiError {
    session_rejection(session_auth_failure(failure))
}

pub(crate) fn session_rejection(
    failure: brz_http_server::AuthFailure,
) -> crate::http_compat::FastApiError {
    match failure {
        brz_http_server::AuthFailure::Internal | brz_http_server::AuthFailure::Unavailable => {
            crate::http_compat::FastApiError::unhandled()
        }
        _ => crate::http_compat::FastApiError::unauthorized(session_auth_detail(failure)),
    }
}

fn user_lookup_failure(error: brz_mysql::MysqlError) -> AuthFailure {
    tracing::error!(%error, "session user lookup failed");
    AuthFailure::Dependency
}

/// Authentication failure classification for source-compatible 401 mapping.
#[derive(Debug)]
pub enum AuthFailure {
    /// `401 {"detail": "Not authenticated"}`: the request carried no bearer
    /// credential, which the source scheme rejects before `get_current_user`.
    NotAuthenticated,
    /// `401 {"detail": "Could not validate credentials"}`.
    InvalidCredentials,
    /// `401 {"detail": "User not activated"}`.
    UserNotActivated,
    /// User lookup failed; this is a server failure, not an invalid credential.
    Dependency,
}

#[cfg(test)]
#[path = "auth_tests.rs"]
mod tests;

#[cfg(test)]
mod scope_contract_tests {
    use super::*;
    #[test]
    fn scope_matches_python_truthiness() {
        for raw in ["null", "false", "0", "0.0", "\"\"", "[]", "{}", "\"read\""] {
            let claims: SessionClaims =
                serde_json::from_str(&format!(r#"{{"sub":"user","scope":{raw}}}"#)).unwrap();
            assert_eq!(
                claims.is_user_session_payload(),
                raw != "\"read\"",
                "scope={raw}"
            );
        }
        let claims: SessionClaims = serde_json::from_str(r#"{"sub":"user"}"#).unwrap();
        assert!(claims.is_user_session_payload());
    }
}

#[cfg(test)]
mod python_compatibility {
    #[test]
    fn session_entry_point_matches_python() {
        let config = crate::config::AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        };
        for (name, claims, expected) in crate::jwt_compat::tests::session_cases() {
            let token = crate::jwt_compat::tests::sign(&claims, b"test-key");
            assert_eq!(
                super::verify_token(&config, &token).is_ok(),
                expected,
                "{name}"
            );
        }
    }
}
