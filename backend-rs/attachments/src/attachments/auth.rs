// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Optional JWT session authentication mirroring
//! `app.core.security.get_current_user_optional` for the attachment download
//! endpoint.
//!
//! `None` (anonymous) when the header is absent, the token fails
//! `decode_jose_jwt`/`verify_token`, or the user is missing or inactive; the
//! download endpoint then applies its share-token/browser fallbacks.
use crate::config::AuthConfig;
use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json};
use chrono::NaiveDateTime;
use jsonwebtoken::Algorithm;

/// A `users` row selected with the source SQLAlchemy projection: every
/// mapped column, labeled `users_<column>`. Only `id` and `is_active` are
/// consumed; the remaining columns are decoded so the statement matches the
/// recorded source query (the replay matcher requires an exact
/// normalized-SQL token match, and the recorded exchange is SQLAlchemy's
/// full twelve-column labeled statement).
#[derive(Debug, FromMysqlRow)]
#[allow(dead_code)]
pub struct UserRow {
    pub users_id: i32,
    #[allow(dead_code)]
    pub users_user_name: String,
    #[mysql(rename = "users_password_hash")]
    pub users_password_hash: String,
    pub users_email: Option<String>,
    pub users_git_info: Option<Json<OpaqueJson>>,
    pub users_is_active: i8,
    pub users_role: String,
    pub users_auth_source: String,
    pub users_preferences: String,
    pub users_created_at: NaiveDateTime,
    pub users_updated_at: NaiveDateTime,
}

pub struct AttachmentUser(pub UserRow);

impl std::ops::Deref for AttachmentUser {
    type Target = UserRow;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl brz_http_server::Authenticator<AttachmentUser> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<AttachmentUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|v| std::str::from_utf8(v).ok());
        get_current_user_optional(&self.state().auth, &self.state().mysql, authorization)
            .await
            .map_err(|_| brz_http_server::AuthFailure::Internal)?
            .map(AttachmentUser)
            .ok_or_else(|| brz_http_server::AuthFailure::missing_credentials("Bearer"))
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a AttachmentUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.users_user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        _failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;
        crate::http_compat::FastApiError::detail(
            brz_http_server::StatusCode::INTERNAL_SERVER_ERROR,
            "Internal Server Error",
        )
        .into_http_error(arena)
    }
}

impl From<crate::auth::UserRow> for UserRow {
    fn from(row: crate::auth::UserRow) -> Self {
        Self {
            users_id: row.id,
            users_user_name: row.user_name,
            users_password_hash: row.users_password_hash,
            users_email: row.email,
            users_git_info: Some(row.git_info),
            users_is_active: row.is_active,
            users_role: row.role,
            users_auth_source: row.auth_source,
            users_preferences: row.preferences,
            users_created_at: row.created_at,
            users_updated_at: row.updated_at,
        }
    }
}

/// Algorithm from settings (`HS256`); shared with the download-token
/// credential, which `_resolve_user_from_download_token` decodes with the
/// same `settings.ALGORITHM`.
pub(super) fn algorithm(config: &AuthConfig) -> Algorithm {
    match config.algorithm.as_str() {
        "HS384" => Algorithm::HS384,
        "HS512" => Algorithm::HS512,
        _ => Algorithm::HS256,
    }
}

/// Keep the original actor and subject IDs through the database lookup.
fn verify_token(config: &AuthConfig, token: &str) -> Option<crate::auth::SessionClaims> {
    crate::auth::decode_session_claims(config, token).filter(|claims| claims.username().is_some())
}

/// `get_current_user_optional`: `None` for every failure mode (invalid,
/// missing, or inactive user) instead of a 401.
pub async fn get_current_user_optional<M>(
    config: &AuthConfig,
    mysql: &M,
    authorization: Option<&str>,
) -> brz_mysql::MysqlResult<Option<UserRow>>
where
    M: brz_mysql::Mysql,
{
    let Some(token) = crate::auth::bearer_credential(authorization) else {
        return Ok(None);
    };
    let Some(claims) = verify_token(config, token) else {
        return Ok(None);
    };
    let user = match crate::auth::session_user_by_claims(mysql, &claims).await {
        Ok(user) => user,
        Err(error) => {
            tracing::error!(%error, "optional session user lookup failed");
            return Ok(None);
        }
    };
    Ok(user.filter(|user| user.is_active != 0).map(UserRow::from))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::EncodingKey;

    fn config() -> AuthConfig {
        AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        }
    }

    fn token_for(claims: serde_json::Value) -> String {
        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret(b"test-key");
        jsonwebtoken::encode(&header, &claims, &key).unwrap()
    }

    #[test]
    fn optional_auth_uses_the_oauth2_scheme() {
        assert_eq!(
            crate::auth::bearer_credential(Some("Bearer abc")),
            Some("abc")
        );
        assert_eq!(
            crate::auth::bearer_credential(Some("bEaReR abc")),
            Some("abc")
        );
        assert_eq!(crate::auth::bearer_credential(Some("abc")), None);
        assert_eq!(crate::auth::bearer_credential(None), None);
    }

    #[test]
    fn verifies_sessions_and_rejects_service_tokens() {
        let token = token_for(serde_json::json!({"sub": "yuxuan25"}));
        assert_eq!(
            verify_token(&config(), &token)
                .and_then(|claims| claims.sub)
                .as_deref(),
            Some("yuxuan25")
        );

        let wework = token_for(serde_json::json!({"sub": "u", "token_use": "wework_access"}));
        assert_eq!(
            verify_token(&config(), &wework)
                .and_then(|claims| claims.sub)
                .as_deref(),
            Some("u")
        );

        let scoped = token_for(serde_json::json!({"sub": "u", "scope": "read"}));
        assert!(verify_token(&config(), &scoped).is_none());

        let api_key = token_for(serde_json::json!({"sub": "u", "token_use": "api_key"}));
        assert!(verify_token(&config(), &api_key).is_none());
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
            let key = EncodingKey::from_secret(b"old-key");
            jsonwebtoken::encode(&header, &serde_json::json!({"sub": "legacy-user"}), &key).unwrap()
        };
        assert_eq!(
            verify_token(&config, &legacy)
                .and_then(|claims| claims.sub)
                .as_deref(),
            Some("legacy-user")
        );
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
                super::verify_token(&config, &token).is_some(),
                expected,
                "{name}"
            );
        }
    }
}

#[cfg(test)]
mod optional_compatibility {
    use super::*;

    #[tokio::test]
    async fn oauth2_optional_rejects_plain_tokens_and_preserves_anonymous_db_failure() {
        let config = AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        };
        let token = crate::jwt_compat::tests::sign(&serde_json::json!({"sub":"u"}), b"test-key");
        let mysql = crate::sql_test_support::KindQueryCapture::failing_reads();
        assert!(
            get_current_user_optional(&config, &mysql, Some(&token))
                .await
                .unwrap()
                .is_none()
        );
        assert!(mysql.queries().is_empty());
        let authorization = format!("bEaReR {token}");
        assert!(
            get_current_user_optional(&config, &mysql, Some(&authorization))
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(mysql.queries().len(), 1);
    }
}
