// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Socket.IO connection authentication.
//!
//! Sources:
//! - `app/api/ws/device_namespace.py::on_connect` (the `/local-executor`
//!   namespace: runner credential, personal API key, else JWT).
//! - `app/api/ws/chat_namespace.py::on_connect` (the `/chat` namespace: JWT).
//!
//! The credential decides the rejection message, so each branch keeps the
//! source's exact string: `Invalid or revoked runner credential`,
//! `Invalid or expired API key`, `Invalid or expired token`, and
//! `Authentication service unavailable` when the API-key read fails.

use crate::config::AuthConfig;
use brz_mysql::MysqlService;
use sha2::{Digest, Sha256};

use crate::auth::{decode_session_claims, session_identity_by_claims};

use crate::user_reader::USER_BY_ID_QUERY;

pub use wegent_device_lifecycle::session::Identity;

/// `API_KEY_PREFIX` (`app/core/auth_utils.py`).
pub(crate) const API_KEY_PREFIX: &str = "wg-";
/// `TOKEN_PREFIX` (`app/services/workspaces/runner_registration.py`).
const RUNNER_TOKEN_PREFIX: &str = "wgr-";
const API_KEY_BY_HASH_QUERY: &str = "SELECT api_keys.id AS api_keys_id, \
     api_keys.user_id AS api_keys_user_id, api_keys.key_hash AS api_keys_key_hash, \
     api_keys.key_prefix AS api_keys_key_prefix, api_keys.name AS api_keys_name, \
     api_keys.key_type AS api_keys_key_type, api_keys.description AS api_keys_description, \
     api_keys.expires_at AS api_keys_expires_at, api_keys.last_used_at AS api_keys_last_used_at, \
     api_keys.is_active AS api_keys_is_active, api_keys.created_at AS api_keys_created_at, \
     api_keys.updated_at AS api_keys_updated_at \
     FROM api_keys \
     WHERE api_keys.key_hash = ? AND api_keys.key_type = ? AND api_keys.is_active = true \
     LIMIT 1";

#[derive(Debug, brz_mysql::FromMysqlRow)]
struct SocketUser {
    #[mysql(rename = "users_id")]
    id: i64,
    #[mysql(rename = "users_user_name")]
    user_name: String,
    #[mysql(rename = "users_email")]
    email: Option<String>,
    #[mysql(rename = "users_is_active")]
    is_active: i8,
}

const RUNNER_DEVICE_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
     kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
     kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds \
     WHERE kinds.id = ? AND kinds.kind = 'Device' AND kinds.namespace = 'default' \
     AND kinds.is_active = true";

/// `get_workspace_kind`: the owning `CollaborationWorkspace` must exist.
const WORKSPACE_QUERY: &str = "SELECT kinds.id AS kinds_id FROM kinds WHERE kinds.id = ? \
     AND kinds.kind = 'CollaborationWorkspace' AND kinds.is_active = true LIMIT 1";

#[derive(Debug, brz_mysql::FromMysqlRow)]
struct ApiKeyRow {
    #[mysql(rename = "api_keys_id")]
    id: i64,
    #[mysql(rename = "api_keys_user_id")]
    user_id: i64,
    #[mysql(rename = "api_keys_expires_at")]
    expires_at: chrono::NaiveDateTime,
}

#[derive(Debug, brz_mysql::FromMysqlRow)]
struct RunnerDeviceRow {
    #[mysql(rename = "kinds_user_id")]
    user_id: i64,
    #[mysql(rename = "kinds_name")]
    name: String,
    #[mysql(rename = "kinds_json")]
    json: serde_json::Value,
}

#[derive(Debug, brz_mysql::FromMysqlRow)]
struct WorkspaceRow {
    #[mysql(rename = "kinds_id")]
    _id: i64,
}

/// Rejection categories the namespace CONNECT turns into CONNECT_ERROR text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    /// The source raised `ConnectionRefusedError(<message>)`.
    Refused(&'static str),
    /// The source's `SQLAlchemyError` branch refused with an unavailable
    /// message.
    StorageUnavailable,
}

impl AuthError {
    /// The CONNECT_ERROR message the client receives.
    #[must_use]
    pub fn message(&self) -> &'static str {
        match self {
            Self::Refused(message) => message,
            Self::StorageUnavailable => "Authentication service unavailable",
        }
    }
}

/// `get_token_expiry` (`app/services/chat/access/auth.py`): the JWT `exp`
/// claim in Unix seconds, decoded without verifying the signature.
///
/// The source stores this at `/chat` connect and `_check_token_expiry`
/// compares it with `datetime.now().timestamp()`; an undecodable token has no
/// expiry, which the source treats as expired.
#[must_use]
pub fn token_expiry(token: &str) -> Option<i64> {
    use base64::Engine as _;
    let payload = token.split('.').nth(1)?;
    let trimmed = payload.trim_end_matches('=');
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
        .ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&decoded).ok()?;
    claims.get("exp").and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_f64().map(|seconds| seconds as i64))
    })
}

/// Verifies one `auth.token` value and retains the signed delegating actor, if any.
///
/// # Errors
///
/// Returns the source's rejection category for invalid, expired, revoked or
/// unverifiable credentials.
pub async fn verify(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    token: &str,
) -> Result<(Identity, Option<i32>), AuthError> {
    if token.starts_with(RUNNER_TOKEN_PREFIX) {
        return verify_runner(mysql, token).await.map(|user| (user, None));
    }
    if token.starts_with(API_KEY_PREFIX) {
        return verify_personal_api_key(mysql, token)
            .await
            .map(|user| (user, None));
    }
    verify_jwt(mysql, auth_config, token).await
}

/// Resolve the active owner of a valid personal API key.
pub(crate) async fn verify_personal_api_key(
    mysql: &impl brz_mysql::Mysql,
    token: &str,
) -> Result<Identity, AuthError> {
    let hash = hex_sha256(token);
    let key: Option<ApiKeyRow> = mysql
        .fetch_optional(API_KEY_BY_HASH_QUERY, (hash, "personal"))
        .await
        .map_err(|error| {
            tracing::error!(%error, "Personal API key lookup failed");
            AuthError::StorageUnavailable
        })?;
    let Some(key) = key.filter(|key| key.expires_at >= chrono::Utc::now().naive_utc()) else {
        return Err(AuthError::Refused("Invalid or expired API key"));
    };
    let unknown = AuthError::Refused("Invalid or expired API key");
    let user: Option<SocketUser> = mysql
        .fetch_optional(USER_BY_ID_QUERY, (key.user_id,))
        .await
        .map_err(|error| {
            tracing::error!(%error, "Personal API key owner lookup failed");
            AuthError::StorageUnavailable
        })?;
    let Some(user) = user.filter(|user| user.is_active != 0) else {
        return Err(unknown);
    };
    Ok(Identity {
        user_id: user.id,
        user_name: user.user_name,
        auth_type: "api_key",
        personal_key_id: Some(key.id),
        email: user.email,
    })
}

pub(super) async fn verify_jwt(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    token: &str,
) -> Result<(Identity, Option<i32>), AuthError> {
    let denied = AuthError::Refused("Invalid or expired token");
    let claims = decode_session_claims(auth_config, token).ok_or_else(|| denied.clone())?;
    let user = session_identity_by_claims(mysql, &claims)
        .await
        .map_err(|error| {
            tracing::error!(%error, "Socket.IO JWT user lookup failed");
            AuthError::StorageUnavailable
        })?;
    let Some(user) = user.filter(|user| user.is_active != 0) else {
        return Err(AuthError::Refused("Invalid or expired token"));
    };
    let identity = Identity {
        user_id: i64::from(user.id),
        user_name: user.user_name,
        auth_type: "jwt",
        personal_key_id: None,
        email: user.email,
    };
    Ok((identity, claims.act.map(|actor| actor.user_id)))
}

async fn verify_runner(mysql: &MysqlService, token: &str) -> Result<Identity, AuthError> {
    let refused = AuthError::Refused("Invalid or revoked runner credential");
    let Some((record_id, secret)) = token
        .strip_prefix(RUNNER_TOKEN_PREFIX)
        .and_then(|rest| rest.split_once('.'))
    else {
        return Err(refused);
    };
    if !record_id.bytes().all(|byte| byte.is_ascii_digit()) || secret.is_empty() {
        return Err(refused);
    }
    let Ok(record_id) = record_id.parse::<i64>() else {
        return Err(refused);
    };
    let device: Option<RunnerDeviceRow> = mysql
        .fetch_optional(RUNNER_DEVICE_QUERY, (record_id,))
        .await
        .map_err(|error| {
            // `on_connect` only rejects a runner with the revocation message;
            // a storage failure ends in the same refusal.
            tracing::error!(%error, "Socket.IO runner credential read failed");
            refused.clone()
        })?;
    let Some(device) = device else {
        return Err(refused);
    };
    let spec = device.json.get("spec").cloned().unwrap_or_default();
    let Some(expected) = spec.get("runnerCredentialHash").and_then(|v| v.as_str()) else {
        return Err(refused);
    };
    let Some(owner) = spec
        .get("workspaceOwnerId")
        .and_then(|value| value.as_str().and_then(|text| text.parse::<i64>().ok()))
    else {
        return Err(refused);
    };
    let workspace: Option<WorkspaceRow> = mysql
        .fetch_optional(WORKSPACE_QUERY, (owner,))
        .await
        .map_err(|error| {
            tracing::error!(%error, "Socket.IO runner workspace read failed");
            refused.clone()
        })?;
    if workspace.is_none() || hex_sha256(secret) != expected {
        return Err(refused);
    }
    Ok(Identity {
        user_id: device.user_id,
        user_name: device.name,
        auth_type: "workspace_runner",
        personal_key_id: None,
        email: None,
    })
}

fn hex_sha256(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_key_digest_matches_sha256_hex() {
        assert_eq!(
            hex_sha256("wg-example"),
            "3c5c446c36686388ef6b466a51b30386c5fdecf6a3413cf484dbda46346d38be"
        );
        assert_eq!(hex_sha256("").len(), 64);
    }

    #[test]
    fn rejection_messages_match_the_source() {
        assert_eq!(
            AuthError::Refused("Invalid or expired API key").message(),
            "Invalid or expired API key"
        );
        assert_eq!(
            AuthError::StorageUnavailable.message(),
            "Authentication service unavailable"
        );
    }
}
