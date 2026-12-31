// SPDX-License-Identifier: Apache-2.0

//! A delegated login has a single effective user and a signed RFC 8693 actor.
//! Never trust the actor, its privileges, or the owner from a request body.

use super::{
    AppAuthenticator, AuthFailure, SessionClaims, SessionUser, TransactionSessionUser,
    USER_BY_NAME_QUERY, UserRow, bearer_credential, decode_session_claims, select_active_user,
    session_auth_failure, user_by_name_text_query, user_lookup_failure,
};
use crate::{config::AuthConfig, http_compat::FastApiError, user_reader::users_projection};
use brz_mysql::{FromMysqlRow, Mysql, MysqlExecutor, MysqlResult};
use serde::Deserialize;

pub const BOT_AUTH_SOURCE: &str = "bot";

#[derive(Debug, Deserialize)]
pub struct Actor {
    pub user_id: i32,
    pub sub: String,
}

/// Account management needs the verified claims as well as the effective user.
pub struct AccountSession<const DIRECT: bool = false>(pub UserRow, pub SessionClaims);

/// Account management and durable credential issuance require the original login.
pub type DirectAccountSession = AccountSession<true>;
const DIRECT_REQUIRED: &str = "A direct user login is required";

impl<const DIRECT: bool> AccountSession<DIRECT> {
    pub fn require_direct(&self) -> Result<(), FastApiError> {
        if self.1.act.is_some() || self.0.auth_source == BOT_AUTH_SOURCE {
            return Err(FastApiError::forbidden(DIRECT_REQUIRED));
        }
        Ok(())
    }

    pub(super) async fn load(
        config: &AuthConfig,
        mysql: &impl Mysql,
        authorization: Option<&str>,
    ) -> Result<Self, AuthFailure> {
        let claims = verified_claims(config, authorization)?;
        let user = TransactionSessionUser::from_claims(&claims)?
            .load(mysql)
            .await?;
        Ok(Self(user, claims))
    }
}

pub(super) fn verified_claims(
    config: &AuthConfig,
    authorization: Option<&str>,
) -> Result<SessionClaims, AuthFailure> {
    let token = bearer_credential(authorization).ok_or(AuthFailure::NotAuthenticated)?;
    decode_session_claims(config, token).ok_or(AuthFailure::InvalidCredentials)
}

/// Both issuance and use check current authority, using the account primary
/// keys, ownership record and unique per-user maintainer grant.
pub async fn authorized_target(
    mysql: &impl Mysql,
    actor_id: i32,
    target_id: i32,
) -> MysqlResult<Option<UserRow>> {
    mysql
        .fetch_optional(target_query(), (actor_id, target_id, target_id.to_string()))
        .await
}

fn target_query() -> &'static str {
    static SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        format!(
            "SELECT {} FROM users JOIN users actor ON actor.id = ? \
         WHERE users.id = ? AND actor.id <> users.id AND users.is_active = 1 \
         AND actor.is_active = 1 AND actor.auth_source <> 'bot' \
         AND (actor.role = 'admin' OR (users.auth_source = 'bot' AND users.role = 'user' \
           AND EXISTS (SELECT 1 FROM kinds k WHERE k.name = ? AND k.kind = 'BotAccount' \
             AND k.namespace = 'default' AND k.is_active = 1 AND (k.user_id = actor.id \
               OR EXISTS (SELECT 1 FROM resource_members m \
                 WHERE m.resource_type = 'BotAccount' AND m.resource_id = users.id \
                 AND m.entity_type = 'user' AND m.entity_id = CAST(actor.id AS CHAR CHARACTER SET ascii) \
                 AND m.status = 'approved' AND m.role = 'Maintainer'))))) LIMIT 1",
            users_projection()
        )
    });
    SQL.as_str()
}

impl std::fmt::Display for TransactionSessionUser {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.user_name)
    }
}

impl From<&str> for TransactionSessionUser {
    fn from(name: &str) -> Self {
        Self {
            user_name: name.into(),
            user_id: None,
            actor_id: None,
        }
    }
}

/// Decode only the session fields on paths that need no preferences or credentials.
#[derive(FromMysqlRow)]
pub struct SessionIdentity {
    #[mysql(rename = "users_id")]
    pub id: i32,
    #[mysql(rename = "users_user_name")]
    pub user_name: String,
    #[mysql(rename = "users_email")]
    pub email: Option<String>,
    #[mysql(rename = "users_is_active")]
    pub is_active: i8,
    #[mysql(rename = "users_auth_source")]
    auth_source: String,
}

trait SessionRow: FromMysqlRow + Send {
    fn binding(&self) -> (i32, &str, &str);
}

impl SessionRow for UserRow {
    fn binding(&self) -> (i32, &str, &str) {
        (self.id, &self.user_name, &self.auth_source)
    }
}

impl SessionRow for SessionIdentity {
    fn binding(&self) -> (i32, &str, &str) {
        (self.id, &self.user_name, &self.auth_source)
    }
}

impl TransactionSessionUser {
    pub fn from_token(config: &AuthConfig, token: &str) -> Option<Self> {
        Self::from_claims(&decode_session_claims(config, token)?).ok()
    }

    pub fn from_claims(claims: &SessionClaims) -> Result<Self, AuthFailure> {
        let user_name = claims.username().ok_or(AuthFailure::InvalidCredentials)?;
        let user_id = claims
            .user_id
            .as_ref()
            .and_then(|id| id.as_i64())
            .map(i32::try_from)
            .transpose()
            .map_err(|_| AuthFailure::InvalidCredentials)?;
        let actor_id = claims.act.as_ref().map(|act| act.user_id);
        if actor_id.is_some() && user_id.is_none() {
            return Err(AuthFailure::InvalidCredentials);
        }
        Ok(Self {
            user_name,
            user_id,
            actor_id,
        })
    }

    // Keep the ID across deferred lookups. Reusing a name must not transfer a login.
    fn bound(&self, user: &impl SessionRow) -> bool {
        let (id, name, source) = user.binding();
        self.user_id.is_none_or(|expected| expected == id)
            && (self.actor_id.is_some() || source != BOT_AUTH_SOURCE)
            && (self.actor_id.is_none() || name == self.user_name)
    }

    pub async fn identity(&self, mut mysql: &impl Mysql) -> MysqlResult<Option<SessionIdentity>> {
        self.query(&mut mysql, false).await
    }

    pub async fn prepared_identity(
        &self,
        tx: &mut impl MysqlExecutor,
    ) -> MysqlResult<Option<SessionIdentity>> {
        self.query(tx, true).await
    }

    pub async fn lookup(&self, mut mysql: &impl Mysql) -> MysqlResult<Option<UserRow>> {
        self.query(&mut mysql, false).await
    }

    pub async fn load(&self, mysql: &impl Mysql) -> Result<UserRow, AuthFailure> {
        select_active_user(self.lookup(mysql).await.map_err(user_lookup_failure)?)
    }

    pub(crate) async fn lookup_in(
        &self,
        mut tx: &mut impl brz_mysql::MysqlTransaction,
    ) -> MysqlResult<Option<UserRow>> {
        self.query(&mut tx, false).await
    }

    pub async fn lookup_prepared(
        &self,
        tx: &mut impl MysqlExecutor,
    ) -> MysqlResult<Option<UserRow>> {
        self.query(tx, true).await
    }

    async fn query<T: SessionRow>(
        &self,
        tx: &mut impl MysqlExecutor,
        prepared: bool,
    ) -> MysqlResult<Option<T>> {
        let row: Option<T> = match (self.actor_id, self.user_id) {
            (Some(actor), Some(target)) => {
                tx.fetch_optional(target_query(), (actor, target, target.to_string()))
                    .await?
            }
            // Keep text lookups for ordinary logins. Bind names that require escaping
            // so the connection's SQL mode cannot change their interpretation.
            _ if prepared
                || self
                    .user_name
                    .bytes()
                    .any(|b| matches!(b, b'\'' | b'\\') || b.is_ascii_control()) =>
            {
                tx.fetch_optional(USER_BY_NAME_QUERY, (self.user_name.as_str(),))
                    .await?
            }
            _ => {
                tx.fetch_optional(user_by_name_text_query(&self.user_name), ())
                    .await?
            }
        };
        Ok(row.filter(|user| self.bound(user)))
    }
}

pub async fn session_identity_by_claims(
    mut mysql: &impl Mysql,
    claims: &SessionClaims,
) -> MysqlResult<Option<SessionIdentity>> {
    let Ok(subject) = TransactionSessionUser::from_claims(claims) else {
        return Ok(None);
    };
    subject.prepared_identity(&mut mysql).await
}

/// Preserve the existing prepared lookup for routes using bound parameters.
pub async fn session_user_by_claims(
    mut mysql: &impl Mysql,
    claims: &SessionClaims,
) -> MysqlResult<Option<UserRow>> {
    let Ok(subject) = TransactionSessionUser::from_claims(claims) else {
        return Ok(None);
    };
    subject.lookup_prepared(&mut mysql).await
}

impl<const DIRECT: bool> brz_http_server::Authenticator<AccountSession<DIRECT>>
    for AppAuthenticator
{
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<AccountSession<DIRECT>, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let session =
            AccountSession::<DIRECT>::load(&self.state().auth, &self.state().mysql, authorization)
                .await
                .map_err(session_auth_failure)?;
        if DIRECT && session.require_direct().is_err() {
            return Err(brz_http_server::AuthFailure::invalid_credentials(
                DIRECT_REQUIRED,
            ));
        }
        Ok(session)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a AccountSession<DIRECT>,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }

    fn reject(
        &self,
        request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        if matches!(
            failure,
            brz_http_server::AuthFailure::InvalidCredentials {
                challenge: DIRECT_REQUIRED
            }
        ) {
            use brz_http_server::IntoHttpError as _;
            return FastApiError::forbidden(DIRECT_REQUIRED).into_http_error(arena);
        }
        <Self as brz_http_server::Authenticator<SessionUser>>::reject(self, request, failure, arena)
    }
}
