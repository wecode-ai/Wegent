// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authentication for `get_current_user_jwt_apikey_tasktoken`
//! (`app.core.security`).
//!
//! Priority order:
//! 1. API key via `X-API-Key` header (prefix `wg-`),
//! 2. API key via `Authorization: Bearer` header (prefix `wg-`),
//! 3. user-session JWT via `Authorization: Bearer` header,
//! 4. task token (JWT with `type=task_token`) as fallback.
//!
//! All failures return `401 {"detail": ...}` with
//! `WWW-Authenticate: Bearer`, matching the source FastAPI exceptions.
use serde::Deserialize;
use sha2::{Digest, Sha256};

#[cfg(test)]
use crate::auth::SessionClaims;
use crate::config::AuthConfig;
pub use crate::flexible_auth_error::AuthError;

/// API key prefix (`app.core.auth_utils.API_KEY_PREFIX`).
const API_KEY_PREFIX: &str = "wg-";

mod scoped;
use scoped::TaskTokenClaims;
pub use scoped::{ExecutionScope, ScopedUser};

/// `users` row used by authentication.
///
/// The source loads the user through `db.query(User)` / `db.get(User, id)`,
/// so every statement returns the complete mapped `User` projection. Reusing
/// the shared [`crate::auth::UserRow`] keeps the labeled column list identical
/// to the recorded exchanges for both the by-name and by-id lookups.
pub use crate::auth::UserRow;

/// Authenticated principal for the shared JWT / API-key / task-token
/// dependency used by task and cloud-project endpoints.
pub struct FlexibleUser(pub UserRow);

impl std::ops::Deref for FlexibleUser {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// Authenticated principal for the flexible credential chain *without* the
/// task-token fallback: a personal API key (`X-API-Key` or
/// `Authorization: Bearer wg-...`) or a user-session JWT.
///
/// Project management endpoints previously authenticated with the
/// session-only dependency, which rejects task tokens (execution-scope
/// credentials such as `project_group_execution`). Unlike [`FlexibleUser`],
/// whose chain ends in a `verify_task_token` fallback, this principal never
/// accepts one: a task token presented as a Bearer credential is an invalid
/// credential, not a degraded owner credential.
pub struct SessionOrApiKeyUser(pub UserRow);

impl std::ops::Deref for SessionOrApiKeyUser {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// `get_current_user_jwt_apikey` (no task-token fallback): the same priority
/// order as [`get_current_user`] minus the task-token step, and with the
/// source's case-insensitive Bearer scheme parsing.
async fn session_or_api_key_user<M>(
    config: &AuthConfig,
    mysql: &M,
    x_api_key: Option<&str>,
    authorization: Option<&str>,
) -> Result<UserRow, AuthError>
where
    M: brz_mysql::Mysql,
{
    let header_api_key = x_api_key.map(str::trim).filter(|value| !value.is_empty());
    // Priority 1: X-API-Key header.
    if let Some(api_key) = header_api_key.filter(|key| is_api_key(key)) {
        return verify_api_key(mysql, api_key)
            .await
            .map_err(AuthError::dependency)?
            .ok_or_else(AuthError::invalid_api_key);
    }
    // Priority 2: Authorization Bearer header, parsed case-insensitively
    // like the source `oauth2_scheme`.
    let token = crate::auth::extract_authorization_token(authorization);
    if header_api_key.is_none() && !token.is_empty() {
        if is_api_key(&token) {
            return verify_api_key(mysql, &token)
                .await
                .map_err(AuthError::dependency)?
                .ok_or_else(AuthError::invalid_api_key);
        }
        // A user-session JWT only; the task-token fallback is deliberately
        // absent.
        return verify_jwt_token_with_db(config, mysql, &token)
            .await
            .map_err(AuthError::dependency)?
            .ok_or_else(AuthError::invalid_credentials);
    }
    Err(AuthError::missing_credentials())
}

/// Flexible credential whose user-session row the handler resolves on its own
/// request transaction.
///
/// `get_current_user_jwt_apikey_tasktoken` declares `db: Session =
/// Depends(get_db)`, and FastAPI caches that dependency per request, so the
/// source's `db.query(User)` is the *same* session transaction as the
/// endpoint's own reads: the user row is loaded on the transaction's
/// connection before the first business statement. [`FlexibleUser`] resolves
/// that row on a pooled connection before the handler and splits the one
/// Source session across two sockets. This principal defers the user-session
/// lookup ([`flexible_user_in_transaction`]); API keys and task tokens keep
/// their eager resolution so every credential path preserves its current
/// behavior.
pub enum TransactionFlexibleUser {
    Session(crate::auth::TransactionSessionUser),
    Resolved(UserRow),
}

const FLEX_MISSING: &str = "Wegent-Flexible-Missing";
const FLEX_INVALID_API_KEY: &str = "Wegent-Flexible-Invalid-Api-Key";

/// `get_current_user_jwt_apikey_tasktoken` failure classification shared by
/// both flexible principals.
fn flexible_failure(error: AuthError) -> brz_http_server::AuthFailure {
    if error.status() == brz_http_server::StatusCode::INTERNAL_SERVER_ERROR {
        brz_http_server::AuthFailure::Internal
    } else if error.detail() == "Missing authentication credentials" {
        brz_http_server::AuthFailure::missing_credentials(FLEX_MISSING)
    } else if error.detail() == "Invalid or expired API key" {
        brz_http_server::AuthFailure::invalid_credentials(FLEX_INVALID_API_KEY)
    } else {
        brz_http_server::AuthFailure::invalid_credentials("Bearer")
    }
}

/// Response for a rejected flexible credential.
fn flexible_rejection(
    failure: brz_http_server::AuthFailure,
    arena: &brz_http_server::EphemeralBytesArena,
) -> brz_http_server::Response {
    use brz_http_server::IntoHttpError as _;

    match failure {
        brz_http_server::AuthFailure::MissingCredentials {
            challenge: FLEX_MISSING,
        } => crate::http_compat::FastApiError::unauthorized("Missing authentication credentials"),
        brz_http_server::AuthFailure::InvalidCredentials {
            challenge: FLEX_INVALID_API_KEY,
        } => crate::http_compat::FastApiError::unauthorized("Invalid or expired API key"),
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

impl brz_http_server::Authenticator<TransactionFlexibleUser> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<TransactionFlexibleUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let x_api_key = request
            .header("x-api-key")
            .and_then(|value| std::str::from_utf8(value).ok());
        let headers = crate::headers::OwnedHeaders::from_pairs([
            ("authorization", authorization),
            ("x-api-key", x_api_key),
        ]);
        let header_api_key = x_api_key
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .filter(|value| is_api_key(value));
        let token = extract_authorization_token(authorization);
        // API keys resolve before the session chain in the source dependency
        // and keep the existing eager lookup.
        if header_api_key.is_some() || is_api_key(&token) {
            return get_current_user(&self.state().auth, &self.state().mysql, &headers.view())
                .await
                .map(TransactionFlexibleUser::Resolved)
                .map_err(flexible_failure);
        }
        // A user-session JWT is the credential whose row the source loads on
        // the request transaction.
        if !token.is_empty()
            && let Some(session) =
                crate::auth::TransactionSessionUser::from_token(&self.state().auth, &token)
        {
            return Ok(TransactionFlexibleUser::Session(session));
        }
        // Task-token fallback (and every rejection detail) keeps the eager
        // dependency behavior.
        get_current_user(&self.state().auth, &self.state().mysql, &headers.view())
            .await
            .map(TransactionFlexibleUser::Resolved)
            .map_err(flexible_failure)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a TransactionFlexibleUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        match principal {
            TransactionFlexibleUser::Session(user_name) => Some(user_name),
            TransactionFlexibleUser::Resolved(user) => Some(&user.user_name),
        }
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        flexible_rejection(failure, arena)
    }
}

impl brz_http_server::Authenticator<FlexibleUser> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<FlexibleUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let x_api_key = request
            .header("x-api-key")
            .and_then(|value| std::str::from_utf8(value).ok());
        let headers = crate::headers::OwnedHeaders::from_pairs([
            ("authorization", authorization),
            ("x-api-key", x_api_key),
        ]);
        get_current_user(&self.state().auth, &self.state().mysql, &headers.view())
            .await
            .map(FlexibleUser)
            .map_err(flexible_failure)
    }

    fn api_log_id<'a>(&'a self, principal: &'a FlexibleUser) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        flexible_rejection(failure, arena)
    }
}

impl brz_http_server::Authenticator<SessionOrApiKeyUser> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<SessionOrApiKeyUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let x_api_key = request
            .header("x-api-key")
            .and_then(|value| std::str::from_utf8(value).ok());
        session_or_api_key_user(
            &self.state().auth,
            &self.state().mysql,
            x_api_key,
            authorization,
        )
        .await
        .map(SessionOrApiKeyUser)
        .map_err(flexible_failure)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a SessionOrApiKeyUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        flexible_rejection(failure, arena)
    }
}

/// The key type and active flag are checked in SQL. The key id is used
/// to update last_used_at after verifying the owner.
const API_KEY_COLUMNS: &str = "api_keys.id AS api_keys_id, \
     api_keys.user_id AS api_keys_user_id, api_keys.key_hash AS api_keys_key_hash, \
     api_keys.key_prefix AS api_keys_key_prefix, api_keys.name AS api_keys_name, \
     api_keys.key_type AS api_keys_key_type, api_keys.description AS api_keys_description, \
     api_keys.expires_at AS api_keys_expires_at, api_keys.last_used_at AS api_keys_last_used_at, \
     api_keys.is_active AS api_keys_is_active, api_keys.created_at AS api_keys_created_at, \
     api_keys.updated_at AS api_keys_updated_at";

/// `users` columns as `db.query(User).filter(User.id == id)` renders them.
const USER_LABELED_COLUMNS: &str = "users.id AS users_id, \
     users.user_name AS users_user_name, users.password_hash AS users_password_hash, \
     users.email AS users_email, users.git_info AS users_git_info, \
     users.is_active AS users_is_active, users.`role` AS users_role, \
     users.auth_source AS users_auth_source, users.preferences AS users_preferences, \
     users.created_at AS users_created_at, users.updated_at AS users_updated_at";

#[derive(Debug, brz_mysql::FromMysqlRow)]
struct ApiKeyEntityRow {
    #[mysql(rename = "api_keys_id")]
    id: i32,
    #[mysql(rename = "api_keys_user_id")]
    user_id: i32,
    #[mysql(rename = "api_keys_expires_at")]
    expires_at: Option<chrono::NaiveDateTime>,
}

fn unexpired_api_key(record: Option<ApiKeyEntityRow>) -> Option<ApiKeyEntityRow> {
    record.filter(|record| {
        record
            .expires_at
            .is_none_or(|expires_at| expires_at >= chrono::Utc::now().naive_utc())
    })
}

/// Find the active personal key matching the SHA-256 hash.
fn find_api_key_text_query(key_hash: &str) -> String {
    let key_hash = crate::sql_support::quote_sql_literal(key_hash);
    format!(
        "SELECT {API_KEY_COLUMNS} \nFROM api_keys \n\
         WHERE api_keys.key_hash = {key_hash} AND api_keys.key_type = 'personal' \
         AND api_keys.is_active = true \n LIMIT 1"
    )
}

/// `db.query(User).filter(User.id == user_id).first()`: the labeled entity
/// read with the identity key inlined.
pub fn user_by_id_text_query(user_id: i32) -> String {
    format!("SELECT {USER_LABELED_COLUMNS} \nFROM users \nWHERE users.id = {user_id} \n LIMIT 1")
}

/// The post-commit `user.user_name` attribute refresh (`db.refresh`): the
/// labeled entity read by primary key, no `LIMIT`.
fn reload_user_text_query(user_id: i32) -> String {
    format!("SELECT {USER_LABELED_COLUMNS} \nFROM users \nWHERE users.id = {user_id}")
}

/// `api_key_record.last_used_at = datetime.utcnow()`: the bookkeeping write
/// with the microsecond timestamp and primary key inlined.
fn last_used_at_update_text_query(api_key_id: i32, now: &str) -> String {
    format!(
        "UPDATE api_keys SET last_used_at='{now}', updated_at=now() \
         WHERE api_keys.id = {api_key_id}"
    )
}

/// Wework endpoints accept only a personal key, even after flexible authentication.
pub async fn wework_api_user(
    mysql: &impl brz_mysql::Mysql,
    x_api_key: Option<&str>,
    authorization: Option<&str>,
) -> Result<UserRow, crate::http_compat::FastApiError> {
    use crate::http_compat::FastApiError;
    let bearer = authorization
        .and_then(|value| value.trim().split_once(char::is_whitespace))
        .filter(|(kind, _)| kind.eq_ignore_ascii_case("bearer"))
        .map(|(_, token)| token.trim());
    let reject = || FastApiError::unauthorized("A valid personal Wegent API key is required");
    let key = x_api_key
        .into_iter()
        .chain(bearer)
        .find(|v| v.starts_with("wg-"))
        .ok_or_else(reject)?;
    verify_api_key(mysql, key)
        .await
        .map_err(|_| FastApiError::internal())?
        .ok_or_else(reject)
}

/// `verify_api_key`: active, unexpired, personal key owned by an active user.
///
/// Update last_used_at and recheck the owner after the write commits.
pub async fn verify_api_key<M>(
    mysql: &M,
    api_key: &str,
) -> Result<Option<UserRow>, brz_mysql::MysqlError>
where
    M: brz_mysql::Mysql,
{
    verify_api_key_with(mysql, api_key, true).await
}

/// `verify_api_key(db, api_key, update_last_used_at=False)`: resolve the
/// key's active owner as a read-only lookup.
///
/// `app.core.security.get_runtime_account` (the runtime-account dependency)
/// selects the personal key and its owner but never writes `last_used_at`, so
/// the recorded chain is exactly the labeled `api_keys` select and the owner
/// `users` read, both as inline text `COM_QUERY` statements.
pub async fn verify_personal_api_key_read_only<M>(
    mysql: &M,
    api_key: &str,
) -> Result<Option<UserRow>, brz_mysql::MysqlError>
where
    M: brz_mysql::Mysql,
{
    verify_api_key_with(mysql, api_key, false).await
}

/// Verify a personal key on the same read-only request transaction as the
/// endpoint's subsequent reads.
pub(crate) async fn verify_personal_api_key_on<T: brz_mysql::MysqlTransaction>(
    transaction: &mut T,
    key_hash: &str,
) -> brz_mysql::MysqlResult<Option<UserRow>> {
    let record = transaction
        .fetch_optional(find_api_key_text_query(key_hash), ())
        .await?;
    let Some(record) = unexpired_api_key(record) else {
        return Ok(None);
    };
    let user: Option<UserRow> = transaction
        .fetch_optional(user_by_id_text_query(record.user_id), ())
        .await?;
    Ok(user.filter(|user| user.is_active != 0))
}

async fn verify_api_key_with<M>(
    mysql: &M,
    api_key: &str,
    update_last_used_at: bool,
) -> Result<Option<UserRow>, brz_mysql::MysqlError>
where
    M: brz_mysql::Mysql,
{
    use brz_mysql::MysqlTransaction as _;

    let key_hash = hex_sha256(api_key.as_bytes());
    let Some((user, key_id)) = resolve_api_key(mysql, &key_hash, update_last_used_at).await? else {
        return Ok(None);
    };
    if !update_last_used_at {
        return Ok(Some(user));
    }
    let refreshed: Option<UserRow> = mysql
        .with_transaction(async |transaction| {
            // A transaction pins this authorization check to the primary. The
            // initial replica reads may predate a revocation or owner change.
            let owner_id = user.id;
            let sql = format!(
                "SELECT {USER_LABELED_COLUMNS} FROM users \
                 INNER JOIN api_keys ON api_keys.user_id = users.id \
                 WHERE api_keys.id = {key_id} AND users.id = {owner_id} \
                 AND api_keys.key_hash = '{key_hash}' AND api_keys.key_type = 'personal' \
                 AND api_keys.is_active = true AND (api_keys.expires_at IS NULL \
                 OR api_keys.expires_at >= UTC_TIMESTAMP(6))"
            );
            transaction.fetch_optional(sql, ()).await
        })
        .await?;
    Ok(refreshed.filter(|user| user.is_active != 0))
}

/// Verify the active owner before optionally updating the key's last usage.
async fn resolve_api_key<M>(
    mysql: &M,
    key_hash: &str,
    update_last_used_at: bool,
) -> Result<Option<(UserRow, i32)>, brz_mysql::MysqlError>
where
    M: brz_mysql::Mysql,
{
    use brz_mysql::MysqlTransaction as _;

    let record: Option<ApiKeyEntityRow> = mysql
        .fetch_optional(find_api_key_text_query(key_hash), ())
        .await?;
    let Some(record) = unexpired_api_key(record) else {
        return Ok(None);
    };
    let user: Option<UserRow> = mysql
        .fetch_optional(user_by_id_text_query(record.user_id), ())
        .await?;
    let Some(user) = user.filter(|user| user.is_active != 0) else {
        return Ok(None);
    };
    if update_last_used_at {
        let now = chrono::Utc::now()
            .naive_utc()
            .format("%Y-%m-%d %H:%M:%S%.6f")
            .to_string();
        let update = last_used_at_update_text_query(record.id, &now);
        mysql
            .with_transaction(async |transaction| {
                transaction.execute(update.as_str(), ()).await.map(|_| ())
            })
            .await?;
    }
    Ok(Some((user, record.id)))
}

/// Defer the owner recheck to the handler's request transaction.
pub(crate) async fn verify_api_key_deferred<M>(
    mysql: &M,
    api_key: &str,
) -> Result<Option<i32>, brz_mysql::MysqlError>
where
    M: brz_mysql::Mysql,
{
    Ok(
        resolve_api_key(mysql, &hex_sha256(api_key.as_bytes()), true)
            .await?
            .map(|(user, _)| user.id),
    )
}

/// Complete a [`TransactionFlexibleUser`] on the handler's request
/// transaction.
///
/// A user-session principal becomes the source `db.query(User)` statement on
/// that transaction, so the endpoint's later reads continue the same
/// connection and transaction. Eagerly resolved API-key and task-token
/// principals keep their already loaded row.
pub async fn flexible_user_in_transaction<T>(
    transaction: &mut T,
    principal: TransactionFlexibleUser,
) -> Result<UserRow, crate::auth::AuthFailure>
where
    T: brz_mysql::MysqlTransaction,
{
    match principal {
        TransactionFlexibleUser::Session(user_name) => {
            crate::auth::session_user_in_transaction(transaction, &user_name).await
        }
        TransactionFlexibleUser::Resolved(user) => Ok(user),
    }
}

/// Flexible credential whose Source `get_db` session continues into the
/// endpoint. Both the user-session row lookup and the personal-API-key
/// post-commit attribute reloads are deferred to the handler's request
/// transaction, so the first endpoint read continues the transaction the
/// authentication left open.
#[derive(Clone)]
pub enum DeferredFlexibleUser {
    Task(i32),
    Session(crate::auth::TransactionSessionUser),
    ApiKey { user_id: i32 },
}

/// Failure while completing a [`DeferredFlexibleUser`] on the request
/// transaction.
#[derive(Debug)]
pub enum DeferredUserError {
    Unauthorized,
    Mysql(brz_mysql::MysqlError),
}

impl DeferredFlexibleUser {
    /// Keep the credential kind available to both project Issue creation routes.
    pub async fn from_headers(
        auth: &AuthConfig,
        mysql: &impl brz_mysql::Mysql,
        authorization: Option<&str>,
        x_api_key: Option<&str>,
    ) -> Result<Self, AuthError> {
        let header_api_key = x_api_key
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .filter(|value| is_api_key(value));
        if let Some(api_key) = header_api_key {
            return deferred_api_key(mysql, api_key).await;
        }
        let token = extract_authorization_token(authorization);
        if is_api_key(&token) {
            return deferred_api_key(mysql, &token).await;
        }
        if !token.is_empty()
            && let Some(session) = crate::auth::TransactionSessionUser::from_token(auth, &token)
        {
            return Ok(DeferredFlexibleUser::Session(session));
        }
        if token.is_empty() {
            return Err(AuthError::missing_credentials());
        }
        task_principal(auth, &token)
            .map(DeferredFlexibleUser::Task)
            .ok_or_else(AuthError::invalid_credentials)
    }
}

impl brz_http_server::Authenticator<DeferredFlexibleUser> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<DeferredFlexibleUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let x_api_key = request
            .header("x-api-key")
            .and_then(|value| std::str::from_utf8(value).ok());
        DeferredFlexibleUser::from_headers(
            &self.state().auth,
            &self.state().mysql,
            authorization,
            x_api_key,
        )
        .await
        .map_err(flexible_failure)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a DeferredFlexibleUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        match principal {
            DeferredFlexibleUser::Task(id) => Some(id),
            DeferredFlexibleUser::Session(user_name) => Some(user_name),
            DeferredFlexibleUser::ApiKey { user_id } => Some(user_id as &dyn std::fmt::Display),
        }
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        flexible_rejection(failure, arena)
    }
}

async fn deferred_api_key<M>(mysql: &M, api_key: &str) -> Result<DeferredFlexibleUser, AuthError>
where
    M: brz_mysql::Mysql,
{
    match verify_api_key_deferred(mysql, api_key).await {
        Ok(Some(user_id)) => Ok(DeferredFlexibleUser::ApiKey { user_id }),
        Ok(None) => Err(AuthError::invalid_api_key()),
        Err(error) => Err(AuthError::dependency(error)),
    }
}

/// Complete a [`DeferredFlexibleUser`] on the handler's request transaction.
///
/// Recheck the active owner of the verified API key, or load the session user.
pub async fn deferred_user_in_transaction<T>(
    transaction: &mut T,
    principal: DeferredFlexibleUser,
) -> Result<UserRow, DeferredUserError>
where
    T: brz_mysql::MysqlTransaction,
{
    let query = match principal {
        DeferredFlexibleUser::Task(id) => user_by_id_text_query(id),
        DeferredFlexibleUser::Session(session) => {
            return crate::auth::select_active_user(
                session
                    .lookup_in(transaction)
                    .await
                    .map_err(DeferredUserError::Mysql)?,
            )
            .map_err(|_| DeferredUserError::Unauthorized);
        }
        DeferredFlexibleUser::ApiKey { user_id } => reload_user_text_query(user_id),
    };
    let user = transaction
        .fetch_optional(query, ())
        .await
        .map_err(DeferredUserError::Mysql)?;
    crate::auth::select_active_user(user).map_err(|_| DeferredUserError::Unauthorized)
}

/// API key shape (`is_api_key`): non-empty and `wg-` prefixed.
fn is_api_key(token: &str) -> bool {
    token.starts_with(API_KEY_PREFIX)
}

/// Decode keys derived from the active key and legacy decode-only keys.
fn decoding_keys(config: &AuthConfig) -> Vec<Vec<u8>> {
    let mut keys = vec![config.jwt_key.as_bytes().to_vec()];
    for key in &config.legacy_jwt_keys {
        if !keys.iter().any(|existing| existing == key.as_bytes()) {
            keys.push(key.as_bytes().to_vec());
        }
    }
    keys
}

/// Task-token decoding with the configured HMAC algorithm.
fn decode_with_keys<T: for<'de> Deserialize<'de>>(config: &AuthConfig, token: &str) -> Option<T> {
    crate::jwt_compat::decode_task(
        token,
        decoding_keys(config),
        crate::auth::algorithm(config)?,
    )
}

/// `extract_authorization_token`: `Bearer ` credential or the plain value.
pub fn extract_authorization_token(authorization: Option<&str>) -> String {
    let Some(header) = authorization else {
        return String::new();
    };
    if let Some(token) = header.strip_prefix("Bearer ") {
        return token.trim().to_string();
    }
    if let Some(token) = header.strip_prefix("bearer ") {
        return token.trim().to_string();
    }
    header.trim().to_string()
}

/// Lowercase hex SHA-256 of `value`.
pub fn hex_sha256(value: &[u8]) -> String {
    let digest = Sha256::digest(value);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// `verify_jwt_token_with_db`: decode a user-session JWT and load the user.
async fn verify_jwt_token_with_db<M>(
    config: &AuthConfig,
    mysql: &M,
    token: &str,
) -> Result<Option<UserRow>, brz_mysql::MysqlError>
where
    M: brz_mysql::Mysql,
{
    let Some(claims) = crate::auth::decode_session_claims(config, token) else {
        return Ok(None);
    };
    let user: Option<UserRow> = crate::auth::session_user_by_claims(mysql, &claims).await?;
    Ok(match user {
        Some(user) if user.is_active != 0 => Some(user),
        _ => None,
    })
}

fn task_principal(config: &AuthConfig, token: &str) -> Option<i32> {
    TaskTokenClaims::verified(config, token).map(|claims| claims.user_id)
}

/// `verify_task_token` fallback: `type=task_token` JWT resolving a user id.
async fn verify_task_token_user<M>(
    config: &AuthConfig,
    mysql: &M,
    token: &str,
) -> Result<Option<ScopedUser>, brz_mysql::MysqlError>
where
    M: brz_mysql::Mysql,
{
    let Some(claims) = TaskTokenClaims::verified(config, token) else {
        return Ok(None);
    };
    let user: Option<UserRow> = mysql
        .fetch_optional(crate::user_reader::USER_BY_ID_QUERY, (claims.user_id,))
        .await?;
    Ok(match user {
        Some(user) if user.is_active != 0 => Some(ScopedUser(user, claims.scope())),
        _ => None,
    })
}

/// `get_current_user_jwt_apikey_tasktoken` with the source priority order.
pub async fn get_current_user<M, H>(
    config: &AuthConfig,
    mysql: &M,
    headers: &H,
) -> Result<UserRow, AuthError>
where
    M: brz_mysql::Mysql,
    H: crate::headers::Headers,
{
    get_scoped_user(config, mysql, headers)
        .await
        .map(|user| user.0)
}

async fn get_scoped_user<M: brz_mysql::Mysql, H: crate::headers::Headers>(
    config: &AuthConfig,
    mysql: &M,
    headers: &H,
) -> Result<ScopedUser, AuthError> {
    let x_api_key = headers
        .header("x-api-key")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let token = extract_authorization_token(headers.header("authorization"));

    // Priority 1: X-API-Key header.
    if let Some(api_key) = x_api_key.filter(|key| is_api_key(key)) {
        return match verify_api_key(mysql, &api_key).await {
            Ok(Some(user)) => Ok(ScopedUser(user, ExecutionScope::Personal)),
            Ok(None) => Err(AuthError::invalid_api_key()),
            Err(error) => Err(AuthError::dependency(error)),
        };
    }

    // Priority 2: Authorization Bearer header.
    if !token.is_empty() {
        if is_api_key(&token) {
            return match verify_api_key(mysql, &token).await {
                Ok(Some(user)) => Ok(ScopedUser(user, ExecutionScope::Personal)),
                Ok(None) => Err(AuthError::invalid_api_key()),
                Err(error) => Err(AuthError::dependency(error)),
            };
        }
        match verify_jwt_token_with_db(config, mysql, &token).await {
            Ok(Some(user)) => return Ok(ScopedUser(user, ExecutionScope::Personal)),
            Ok(None) => {}
            Err(error) => return Err(AuthError::dependency(error)),
        }
        return match verify_task_token_user(config, mysql, &token).await {
            Ok(Some(user)) => Ok(user),
            Ok(None) => Err(AuthError::invalid_credentials()),
            Err(error) => Err(AuthError::dependency(error)),
        };
    }

    Err(AuthError::missing_credentials())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_key_shape_requires_wg_prefix() {
        assert!(is_api_key("wg-abcdef"));
        assert!(!is_api_key("jwt-value"));
        assert!(!is_api_key(""));
    }

    #[test]
    fn extracts_bearer_and_plain_tokens() {
        assert_eq!(extract_authorization_token(Some("Bearer tok")), "tok");
        assert_eq!(extract_authorization_token(Some("tok")), "tok");
        assert_eq!(extract_authorization_token(None), "");
    }

    #[test]
    fn session_payload_filter() {
        let claims = |scope: Option<serde_json::Value>, token_use: Option<&str>| SessionClaims {
            act: None,
            user_id: None,
            sub: Some("qindi".to_string()),
            scope,
            token_use: token_use.map(str::to_string),
            exp: None,
        };
        assert!(claims(None, None).is_user_session_payload());
        assert!(claims(None, Some("wework_access")).is_user_session_payload());
        assert!(!claims(Some(serde_json::json!("read")), None).is_user_session_payload());
        assert!(!claims(None, Some("other")).is_user_session_payload());
    }

    #[test]
    fn sha256_is_lowercase_hex() {
        assert_eq!(
            hex_sha256(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn api_key_lookup_reads_the_source_entity() {
        let sql = find_api_key_text_query("abc123");
        assert!(!sql.contains('?'), "{sql}");
        assert!(sql.starts_with("SELECT api_keys.id AS api_keys_id,"));
        assert!(sql.contains("api_keys.updated_at AS api_keys_updated_at \nFROM api_keys"));
        assert!(
            sql.contains(
                "WHERE api_keys.key_hash = 'abc123' AND api_keys.key_type = 'personal' \
                 AND api_keys.is_active = true"
            ),
            "{sql}"
        );
        assert!(sql.ends_with(" \n LIMIT 1"), "{sql}");
    }

    /// The owner read (seq 2875) is the labeled `users` entity with the id
    /// inlined and the source's `LIMIT 1`.
    #[test]
    fn owner_read_is_the_recorded_text_statement() {
        let sql = user_by_id_text_query(157);
        assert!(!sql.contains('?'), "{sql}");
        assert!(sql.starts_with("SELECT users.id AS users_id,"), "{sql}");
        assert!(
            sql.contains("FROM users \nWHERE users.id = 157 \n LIMIT 1"),
            "{sql}"
        );
    }

    #[test]
    fn post_commit_owner_refresh_reads_by_primary_key_without_limit() {
        let user = reload_user_text_query(157);
        assert!(user.starts_with("SELECT users.id AS users_id,"), "{user}");
        assert!(
            user.ends_with("FROM users \nWHERE users.id = 157"),
            "{user}"
        );
        assert!(!user.to_uppercase().contains("LIMIT"), "{user}");
    }

    /// The bookkeeping write (seq 2892) inlines the microsecond timestamp and
    /// the primary key and keeps `updated_at=now()`.
    #[test]
    fn last_used_at_update_is_the_recorded_text_statement() {
        assert_eq!(
            last_used_at_update_text_query(4062, "2026-11-29 21:12:00.279151"),
            "UPDATE api_keys SET last_used_at='2026-11-29 21:12:00.279151', \
             updated_at=now() WHERE api_keys.id = 4062"
        );
    }
}

#[cfg(test)]
mod task_jwt_compatibility {
    #[test]
    fn task_fallback_validates_pyjwt_claims() {
        let config = crate::config::AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        };
        let now = jsonwebtoken::get_current_timestamp();
        for (delta, expected) in [
            (serde_json::json!({}), true),
            (serde_json::json!({"exp":(now+600).to_string()}), true),
            (serde_json::json!({"exp":now-30}), false),
            (serde_json::json!({"nbf":now+300}), false),
            (serde_json::json!({"iat":now+300}), false),
            (serde_json::json!({"aud":"other-service"}), false),
            (serde_json::json!({"jti":123}), false),
        ] {
            let mut claims = serde_json::json!({"type":"task_token","user_id":1,
                "user_name":"u","task_id":1,"subtask_id":1});
            claims
                .as_object_mut()
                .unwrap()
                .extend(delta.as_object().unwrap().clone());
            let token = crate::jwt_compat::tests::sign(&claims, b"test-key");
            assert_eq!(
                super::task_principal(&config, &token),
                expected.then_some(1)
            );
            assert_eq!(
                super::decode_with_keys::<serde_json::Value>(&config, &token).is_some(),
                expected,
                "{delta}"
            );
        }
    }
}
