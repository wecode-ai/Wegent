// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authentication for model catalogs and inference gateways.

use crate::auth::{AppAuthenticator, AuthFailure, UserRow};
use crate::config::AuthConfig;
use crate::flexible_auth::{hex_sha256, verify_personal_api_key_on};
use crate::http_compat::FastApiError;
use std::{future::Future, pin::Pin};

pub const MODEL_INFERENCE_SCOPE: &str = "model:inference";

/// Resolve a currently valid personal API key to its active owner.
pub trait PersonalModelKeyReader: Send + Sync {
    fn owner_id<'a>(
        &'a self,
        token: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<i32, AuthFailure>> + Send + 'a>>;
}

#[derive(Debug, PartialEq)]
pub enum RuntimeModelIdentity {
    Session(String),
    Inference(String, i64),
    PersonalKey(i32),
}

/// Model requests accept user sessions and personal device API keys.
pub struct RuntimeModelUser<const INFERENCE: bool = false>(pub UserRow, pub Option<i64>);

/// Runtime-model credential whose database verification runs on the
/// handler's request transaction.
///
/// FastAPI caches `Depends(get_db)` per request, so an endpoint that also
/// declares `db: Session = Depends(get_db)` shares `get_current_user`'s
/// `db.query(User)` transaction with its own reads: the user row is the first
/// statement on the request session's connection. This principal defers that
/// lookup so the handler can issue it on the transaction that also reads the
/// Model row.
///
/// A personal device key uses that same transaction for its read-only key
/// and owner lookup.
pub enum TransactionRuntimeModelUser {
    Session(String),
    /// A model-inference token bound to one Model Kind row.
    Inference(String, i64),
    PersonalKeyHash(String),
}

impl brz_http_server::Authenticator<TransactionRuntimeModelUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<TransactionRuntimeModelUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let token = crate::auth::bearer_credential(authorization)
            .ok_or(AuthFailure::NotAuthenticated)
            .map_err(crate::auth::session_auth_failure)?;
        if token.starts_with("wg-") {
            return Ok(TransactionRuntimeModelUser::PersonalKeyHash(hex_sha256(
                token.as_bytes(),
            )));
        }
        let (name, model_kind_id) = runtime_model_jwt(&self.state().auth, token)
            .map_err(crate::auth::session_auth_failure)?;
        Ok(match model_kind_id {
            Some(id) => TransactionRuntimeModelUser::Inference(name, id),
            None => TransactionRuntimeModelUser::Session(name),
        })
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a TransactionRuntimeModelUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        match principal {
            TransactionRuntimeModelUser::Session(user_name)
            | TransactionRuntimeModelUser::Inference(user_name, _) => Some(user_name),
            TransactionRuntimeModelUser::PersonalKeyHash(_) => None,
        }
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;
        crate::auth::session_rejection(failure).into_http_error(arena)
    }
}

impl<const INFERENCE: bool> brz_http_server::Authenticator<RuntimeModelUser<INFERENCE>>
    for AppAuthenticator
{
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<RuntimeModelUser<INFERENCE>, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let token = crate::auth::bearer_credential(authorization)
            .ok_or(AuthFailure::NotAuthenticated)
            .map_err(crate::auth::session_auth_failure)?;
        let identity = verify_runtime_model_token(
            &self.state().auth,
            self.state().runtime_model_keys.as_ref(),
            token,
        )
        .await
        .map_err(crate::auth::session_auth_failure)?;
        let binding = match &identity {
            RuntimeModelIdentity::Inference(_, id) if INFERENCE => Some(*id),
            RuntimeModelIdentity::Inference(..) => {
                return Err(crate::auth::session_auth_failure(
                    AuthFailure::InvalidCredentials,
                ));
            }
            _ => None,
        };
        let user = match identity {
            RuntimeModelIdentity::Inference(name, _) | RuntimeModelIdentity::Session(name) => {
                crate::auth::active_user_by_name(&self.state().mysql, &name).await
            }
            RuntimeModelIdentity::PersonalKey(id) => {
                active_user_by_id(&self.state().mysql, id).await
            }
        };
        user.map(|user| RuntimeModelUser(user, binding))
            .map_err(crate::auth::session_auth_failure)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a RuntimeModelUser<INFERENCE>,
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
        crate::auth::session_rejection(failure).into_http_error(arena)
    }
}

/// Resolve model identity from a verified session or personal API key.
pub async fn verify_runtime_model_token(
    config: &AuthConfig,
    keys: &dyn PersonalModelKeyReader,
    token: &str,
) -> Result<RuntimeModelIdentity, AuthFailure> {
    if token.starts_with("wg-") {
        return keys
            .owner_id(token)
            .await
            .map(RuntimeModelIdentity::PersonalKey);
    }
    let (name, model_kind_id) = runtime_model_jwt(config, token)?;
    Ok(match model_kind_id {
        Some(id) => RuntimeModelIdentity::Inference(name, id),
        None => RuntimeModelIdentity::Session(name),
    })
}

fn runtime_model_jwt(
    config: &AuthConfig,
    token: &str,
) -> Result<(String, Option<i64>), AuthFailure> {
    #[derive(serde::Deserialize)]
    struct ModelClaims {
        #[serde(flatten)]
        session: crate::auth::SessionClaims,
        model_kind_id: Option<i64>,
    }
    let ModelClaims {
        session: claims,
        model_kind_id,
    } = crate::jwt_compat::decode_jose(
        token,
        crate::auth::decoding_keys(config),
        crate::auth::algorithm(config).ok_or(AuthFailure::InvalidCredentials)?,
    )
    .ok_or(AuthFailure::InvalidCredentials)?;
    if claims.scope.as_ref().and_then(serde_json::Value::as_str) == Some(MODEL_INFERENCE_SCOPE)
        && claims.token_use.is_none()
    {
        let id = model_kind_id
            .filter(|id| *id > 0)
            .ok_or(AuthFailure::InvalidCredentials)?;
        return claims
            .sub
            .filter(|name| !name.is_empty())
            .map(|name| (name, Some(id)))
            .ok_or(AuthFailure::InvalidCredentials);
    }
    claims
        .username()
        .map(|name| (name, None))
        .ok_or(AuthFailure::InvalidCredentials)
}

/// `db.query(User).filter(User.id == owner_id)`: the personal-key owner read.
async fn active_user_by_id<M: brz_mysql::Mysql>(
    mysql: &M,
    owner_id: i32,
) -> Result<UserRow, AuthFailure> {
    let user: Option<UserRow> = mysql
        .fetch_optional(crate::user_reader::USER_BY_ID_QUERY, (owner_id,))
        .await
        .map_err(|_| AuthFailure::Dependency)?;
    crate::auth::select_active_user(user)
}

/// Complete a [`TransactionRuntimeModelUser`] on the handler's request
/// transaction.
///
/// A session principal becomes the source `db.query(User)` statement on that
/// transaction, so the later Model read continues the same connection and
/// transaction instead of opening an autocommit pool read.
pub async fn runtime_model_user_in_transaction<T>(
    transaction: &mut T,
    principal: TransactionRuntimeModelUser,
) -> Result<(UserRow, Option<i64>), FastApiError>
where
    T: brz_mysql::MysqlTransaction,
{
    match principal {
        TransactionRuntimeModelUser::Session(user_name) => Ok((
            crate::auth::session_user_in_transaction(transaction, &user_name)
                .await
                .map_err(crate::auth::session_auth_error)?,
            None,
        )),
        TransactionRuntimeModelUser::Inference(user_name, model_kind_id) => Ok((
            crate::auth::session_user_in_transaction(transaction, &user_name)
                .await
                .map_err(crate::auth::session_auth_error)?,
            Some(model_kind_id),
        )),
        TransactionRuntimeModelUser::PersonalKeyHash(key_hash) => {
            let user = verify_personal_api_key_on(transaction, &key_hash)
                .await
                .map_err(|error| {
                    tracing::error!(%error, "runtime model personal key lookup failed");
                    FastApiError::unhandled()
                })?
                .ok_or_else(|| FastApiError::unauthorized("Invalid or expired API key"))?;
            Ok((user, None))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Keys;

    impl PersonalModelKeyReader for Keys {
        fn owner_id<'a>(
            &'a self,
            token: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<i32, AuthFailure>> + Send + 'a>> {
            Box::pin(async move {
                if token == "wg-valid-device-key" {
                    Ok(7)
                } else {
                    Err(AuthFailure::InvalidCredentials)
                }
            })
        }
    }

    fn config() -> AuthConfig {
        AuthConfig {
            jwt_key: "model-auth-test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        }
    }

    #[tokio::test]
    async fn model_requests_resolve_personal_keys_and_reject_invalid_credentials() {
        assert_eq!(
            verify_runtime_model_token(&config(), &Keys, "wg-valid-device-key")
                .await
                .unwrap(),
            RuntimeModelIdentity::PersonalKey(7)
        );
        for token in [
            "wg-revoked-device-key",
            "wg-valid-device-key#another-user",
            "not-a-jwt",
        ] {
            assert!(matches!(
                verify_runtime_model_token(&config(), &Keys, token).await,
                Err(AuthFailure::InvalidCredentials)
            ));
        }
        assert!(crate::auth::verify_token(&config(), "wg-valid-device-key").is_err());
    }

    #[tokio::test]
    async fn model_requests_preserve_session_claim_boundaries() {
        let config = config();
        for (claims, accepted) in [
            (serde_json::json!({"sub":"session-owner"}), true),
            (
                serde_json::json!({"sub":"session-owner","scope":MODEL_INFERENCE_SCOPE}),
                false,
            ),
            (
                serde_json::json!({"sub":"session-owner","scope":MODEL_INFERENCE_SCOPE,"model_kind_id":7}),
                true,
            ),
            (
                serde_json::json!({"sub":"session-owner","token_use":"wework_access"}),
                true,
            ),
            (
                serde_json::json!({"sub":"session-owner","scope":"read"}),
                false,
            ),
            (
                serde_json::json!({"sub":"session-owner","token_use":"wework_refresh"}),
                false,
            ),
        ] {
            let token = crate::wework_auth_tokens::create_token(
                &config.jwt_key,
                &config.algorithm,
                claims.clone(),
            )
            .unwrap();
            let result = verify_runtime_model_token(&config, &Keys, &token).await;
            if claims["scope"] == MODEL_INFERENCE_SCOPE {
                assert!(crate::auth::verify_token(&config, &token).is_err());
            }
            assert_eq!(result.is_ok(), accepted);
        }
    }
}
