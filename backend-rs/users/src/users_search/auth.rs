// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! JWT session verification and user lookup.
//!
//! Mirrors `app.core.security.get_current_user`: decode the bearer token
//! (`app.core.jwt_compat.decode_jose_jwt` with the active then legacy
//! signing keys, `app.core.session_token.is_user_session_payload`), then
//! load the user row and reject missing or inactive users with
//! `401 {"detail": ...}`.
#[cfg(test)]
use jsonwebtoken::Algorithm;

use super::auth_error::AuthError;
use crate::config::AuthConfig;

pub use crate::auth::UserRow;

/// Keep the original actor and subject IDs through the database lookup.
fn verify_token(config: &AuthConfig, token: &str) -> Result<crate::auth::SessionClaims, AuthError> {
    crate::auth::decode_session_claims(config, token)
        .filter(|claims| claims.username().is_some())
        .ok_or_else(AuthError::invalid_credentials)
}

/// `get_current_user`: verify the bearer token and load the active user.
pub async fn get_current_user<M>(
    config: &AuthConfig,
    mysql: &M,
    authorization: Option<&str>,
) -> Result<UserRow, AuthError>
where
    M: brz_mysql::Mysql,
{
    let token =
        crate::auth::bearer_credential(authorization).ok_or_else(AuthError::missing_token)?;
    let claims = verify_token(config, token)?;
    let user = crate::auth::session_user_by_claims(mysql, &claims)
        .await
        .map_err(AuthError::dependency)?;
    match user {
        None => Err(AuthError::invalid_credentials()),
        Some(user) if user.is_active == 0 => Err(AuthError::user_not_activated()),
        Some(user) => Ok(user),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AuthConfig;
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
        let key = EncodingKey::from_secret("test-key".as_bytes());
        jsonwebtoken::encode(&header, &claims, &key).unwrap()
    }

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
            assert!(
                get_current_user(&config, &mysql, authorization.as_deref())
                    .await
                    .is_err()
            );
            assert_eq!(mysql.queries().len(), queries);
        }
    }

    #[test]
    fn verifies_session_token_and_rejects_scoped_tokens() {
        let token = token_for(serde_json::json!({"sub": "junlong5"}));
        assert_eq!(
            verify_token(&config(), &token).unwrap().sub.as_deref(),
            Some("junlong5")
        );

        let scoped = token_for(serde_json::json!({"sub": "u", "scope": "read"}));
        assert!(verify_token(&config(), &scoped).is_err());

        let service = token_for(serde_json::json!({"sub": "u", "token_use": "api_key"}));
        assert!(verify_token(&config(), &service).is_err());

        let wework = token_for(serde_json::json!({"sub": "u", "token_use": "wework_access"}));
        assert_eq!(
            verify_token(&config(), &wework).unwrap().sub.as_deref(),
            Some("u")
        );
    }

    #[test]
    fn rejects_wrong_signature_and_missing_sub() {
        let foreign = {
            let header = jsonwebtoken::Header::new(Algorithm::HS256);
            let key = EncodingKey::from_secret("other-key".as_bytes());
            jsonwebtoken::encode(&header, &serde_json::json!({"sub": "u"}), &key).unwrap()
        };
        assert!(verify_token(&config(), &foreign).is_err());

        let no_sub = token_for(serde_json::json!({"user_id": 1}));
        assert!(verify_token(&config(), &no_sub).is_err());
    }

    #[test]
    fn rotates_to_legacy_key() {
        let config = AuthConfig {
            jwt_key: "new-key".to_string(),
            legacy_jwt_keys: vec!["old-key".to_string()],
            algorithm: "HS256".to_string(),
        };
        let legacy_token = {
            let header = jsonwebtoken::Header::new(Algorithm::HS256);
            let key = EncodingKey::from_secret("old-key".as_bytes());
            jsonwebtoken::encode(&header, &serde_json::json!({"sub": "legacy-user"}), &key).unwrap()
        };
        assert_eq!(
            verify_token(&config, &legacy_token).unwrap().sub.as_deref(),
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
                super::verify_token(&config, &token).is_ok(),
                expected,
                "{name}"
            );
        }
    }
}
