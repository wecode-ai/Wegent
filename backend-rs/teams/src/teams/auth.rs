// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authentication for `get_current_user`
//! (`app.core.security.get_current_user`, OAuth2 Bearer JWT only).
//!
//! The source endpoint depends on `security.get_current_user`, which decodes
//! a user-session JWT from the `Authorization: Bearer` header, resolves the
//! `users` row by `user_name`, and rejects missing, invalid, or inactive
//! users with `401 {"detail": ...}` and `WWW-Authenticate: Bearer`.

use super::auth_error::AuthError;
use crate::auth::AppAuthenticator;
#[cfg(test)]
use crate::auth::SessionClaims;
use crate::config::AuthConfig;

/// The session fields used by team handlers and request logging.
#[derive(Debug)]
pub struct UserRow {
    pub users_id: i32,
    pub users_user_name: String,
    pub users_preferences: String,
}

/// User principal for endpoints whose source uses the teams/OAuth2-flavoured
/// `get_current_user` dependency and its endpoint-specific SQL projection.
pub struct TeamsUser(pub UserRow);

impl std::ops::Deref for TeamsUser {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

const NOT_AUTHENTICATED: &str = "Wegent-Teams-Not-Authenticated";
const USER_NOT_ACTIVATED: &str = "Wegent-Teams-User-Not-Activated";

impl brz_http_server::Authenticator<TeamsUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<TeamsUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let headers = crate::headers::OwnedHeaders::from_pairs([("authorization", authorization)]);
        get_current_user(&self.state().auth, &self.state().mysql, &headers.view())
            .await
            .map(TeamsUser)
            .map_err(|error| match error {
                AuthError::NotAuthenticated => {
                    brz_http_server::AuthFailure::missing_credentials(NOT_AUTHENTICATED)
                }
                AuthError::CouldNotValidateCredentials => {
                    brz_http_server::AuthFailure::invalid_credentials("Bearer")
                }
                AuthError::UserNotActivated => {
                    brz_http_server::AuthFailure::invalid_credentials(USER_NOT_ACTIVATED)
                }
                AuthError::Dependency(_) => brz_http_server::AuthFailure::Internal,
            })
    }

    fn api_log_id<'a>(&'a self, principal: &'a TeamsUser) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.users_user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;

        let error = match failure {
            brz_http_server::AuthFailure::MissingCredentials {
                challenge: NOT_AUTHENTICATED,
            } => AuthError::NotAuthenticated,
            brz_http_server::AuthFailure::InvalidCredentials {
                challenge: USER_NOT_ACTIVATED,
            } => AuthError::UserNotActivated,
            brz_http_server::AuthFailure::Internal | brz_http_server::AuthFailure::Unavailable => {
                AuthError::Dependency("authentication dependency failed".to_string())
            }
            _ => AuthError::CouldNotValidateCredentials,
        };
        crate::http_compat::FastApiError::from(error).into_http_error(arena)
    }
}

/// `verify_token` + user lookup (`get_current_user`).
pub async fn get_current_user<M, H>(
    config: &AuthConfig,
    mysql: &M,
    headers: &H,
) -> Result<UserRow, AuthError>
where
    M: brz_mysql::Mysql,
    H: crate::headers::Headers,
{
    let token = crate::auth::bearer_credential(headers.header("authorization"))
        .ok_or_else(AuthError::not_authenticated)?;
    let claims = crate::auth::decode_session_claims(config, token)
        .ok_or_else(AuthError::could_not_validate_credentials)?;
    let user = crate::auth::session_user_by_claims(mysql, &claims)
        .await
        .map_err(AuthError::dependency)?;
    match user {
        Some(user) if user.is_active != 0 => Ok(UserRow {
            users_id: user.id,
            users_user_name: user.user_name,
            users_preferences: user.preferences,
        }),
        Some(_) => Err(AuthError::user_not_activated()),
        None => Err(AuthError::could_not_validate_credentials()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn oauth2_scheme_controls_user_lookup() {
        let config = crate::config::AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        };
        let token = crate::jwt_compat::tests::sign(&serde_json::json!({"sub":"u"}), b"test-key");
        for (authorization, queries) in [
            (Some(token.clone()), 0),
            (Some(format!("bEaReR {token}")), 1),
            (Some(format!("Bearer {token}")), 1),
            (None, 0),
        ] {
            let mysql = crate::sql_test_support::KindQueryCapture::default();
            let headers = crate::headers::OwnedHeaders::from_pairs([(
                "authorization",
                authorization.as_deref(),
            )]);
            assert!(
                get_current_user(&config, &mysql, &headers.view())
                    .await
                    .is_err()
            );
            assert_eq!(mysql.queries().len(), queries);
        }
    }

    #[test]
    fn session_payload_filter() {
        let claims = |scope: Option<serde_json::Value>, token_use: Option<&str>| SessionClaims {
            act: None,
            user_id: None,
            sub: Some("ziping6".to_string()),
            scope,
            token_use: token_use.map(str::to_string),
            exp: None,
        };
        assert!(claims(None, None).is_user_session_payload());
        assert!(claims(None, Some("wework_access")).is_user_session_payload());
        assert!(!claims(Some(serde_json::json!("read")), None).is_user_session_payload());
        assert!(!claims(None, Some("other")).is_user_session_payload());
    }
}
