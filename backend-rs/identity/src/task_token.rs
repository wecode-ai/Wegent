// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wegent task-token verification (`app.services.auth.task_token`).
//!
//! `extract_token_from_header` keeps only the credential of a two-token
//! `Bearer <token>` header, and `verify_task_token` decodes a
//! `type=task_token` JWT with the active key and then each configured legacy
//! decode-only key (`jwt_compat.decode_pyjwt`): signature and `exp` are
//! validated with no leeway, `nbf` is honoured, and no audience is required.
//! `task_id`, `subtask_id`, `user_id` and `user_name` are read with `[]` in
//! the source, so a missing one rejects the token; `exp` is read with `.get`
//! and defaults to `0`.
//!
//! Both the runtime-user endpoint and the MCP servers authenticate with this
//! contract.

use std::collections::HashSet;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode};
use serde::Deserialize;
use serde_json::Value;

use crate::config::AuthConfig;
use crate::jwt_compat::{TaskTokenValidationError, decode_task_with_key_index};

/// `verify_task_token`'s required `type` claim value.
const TASK_TOKEN_TYPE: &str = "task_token";

// Align renewal to the verified login or admitted dispatch, so a wall-clock hour boundary cannot
// invalidate the shell and MCP context mid-session. Longer logins still use
// hourly windows and the runtime credential keeps its 23–24 hour lifetime.
fn personal_runtime_expiry(now: i64, renewal_anchor: i64) -> i64 {
    const HOUR: i64 = 3600;
    let elapsed = (now - renewal_anchor.rem_euclid(HOUR)).rem_euclid(HOUR);
    now - elapsed + 24 * HOUR
}

pub fn create_personal_runtime_token(
    config: &AuthConfig,
    user_id: i64,
    user_name: &str,
    renewal_anchor: i64,
) -> Result<String, crate::http_compat::FastApiError> {
    issue_runtime_token(config, user_id, user_name, renewal_anchor, None)
}

#[derive(serde::Serialize, Deserialize, Clone, Debug)]
pub struct RuntimeBinding {
    pub device: String,
    pub execution: Option<i64>,
    pub task: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub private_conversation: bool,
}

/// Only the Linux E2E image can opt into the accelerated renewal clock.
pub fn runtime_lifetime(seconds: i64) -> i64 {
    if option_env!("WEGENT_DESKTOP_E2E_BUILD") != Some("1") {
        return seconds;
    }
    match std::env::var("WEGENT_E2E_RUNTIME_RENEWAL").as_deref() {
        Ok("local-pause") => 6,
        Ok("1") => 8,
        _ => seconds,
    }
}

/// The actor and scope travel together from admission through every renewal.
pub struct RuntimeIdentity {
    pub actor: i64,
    pub binding: RuntimeBinding,
}

impl RuntimeIdentity {
    pub fn personal(actor: i64, device: &str, task: String, private_conversation: bool) -> Self {
        Self {
            actor,
            binding: RuntimeBinding {
                device: device.into(),
                execution: None,
                task,
                private_conversation,
            },
        }
    }

    pub fn dispatch(assigner: i64, device: &str, task: &str, execution: i64) -> Self {
        Self {
            actor: assigner,
            binding: RuntimeBinding {
                device: device.into(),
                execution: Some(execution),
                task: task.into(),
                private_conversation: false,
            },
        }
    }

    pub fn issue(
        &self,
        config: &AuthConfig,
        name: &str,
        anchor: i64,
    ) -> Result<String, crate::http_compat::FastApiError> {
        issue_runtime_token(config, self.actor, name, anchor, Some(&self.binding))
    }
}

fn issue_runtime_token(
    config: &AuthConfig,
    user_id: i64,
    user_name: &str,
    renewal_anchor: i64,
    binding: Option<&RuntimeBinding>,
) -> Result<String, crate::http_compat::FastApiError> {
    let now = chrono::Utc::now().timestamp();
    let expires_at = now + runtime_lifetime(personal_runtime_expiry(now, renewal_anchor) - now);
    let mut claims = serde_json::json!({
        "type": TASK_TOKEN_TYPE,
        "task_id": 0,
        "subtask_id": 0,
        "user_id": user_id,
        "user_name": user_name,
        "exp": expires_at,
    });
    if let Some(binding) = binding {
        claims["runtime_binding"] = serde_json::json!(binding);
        // A recovery proof is never an API access token. It requires fresh device and turn checks.
        claims["renewal_proof"] = Value::String(crate::wework_auth_tokens::create_token(
            &config.jwt_key,
            &config.algorithm,
            serde_json::json!({
                "type":"runtime_renewal", "actor":user_id, "binding":binding,
                "access_exp":expires_at,"exp":expires_at+86400,
            }),
        )?);
    }
    crate::wework_auth_tokens::create_token(&config.jwt_key, &config.algorithm, claims)
}

#[derive(Deserialize)]
struct RecoveryProof {
    #[serde(rename = "type")]
    kind: String,
    actor: i64,
    binding: RuntimeBinding,
    access_exp: i64,
}

pub fn recovery_identity(
    config: &AuthConfig,
    proof: &str,
    device: &str,
) -> Option<RuntimeIdentity> {
    let mut validation = Validation::new(algorithm(config));
    validation.leeway = 0;
    let claims = decoding_keys(config)
        .find_map(|key| {
            decode::<RecoveryProof>(proof, &DecodingKey::from_secret(key), &validation).ok()
        })?
        .claims;
    let now = chrono::Utc::now().timestamp();
    (claims.kind == "runtime_renewal"
        && claims.actor > 0
        && !device.is_empty()
        && claims.binding.device == device
        && !claims.binding.task.is_empty()
        && claims.access_exp <= now
        && claims.access_exp > now - 86400)
        .then_some(RuntimeIdentity {
            actor: claims.actor,
            binding: claims.binding,
        })
}

pub fn renewal_identity(config: &AuthConfig, token: &str, device: &str) -> Option<RuntimeIdentity> {
    let claims = decode_task_token(config, token)?;
    let binding = claims.runtime_binding?;
    let remaining = claims.exp? - chrono::Utc::now().timestamp();
    (claims.token_type.as_deref() == Some(TASK_TOKEN_TYPE)
        && claims.task_id == 0
        && claims.subtask_id == 0
        && claims.user_id > 0
        && !device.is_empty()
        && binding.device == device
        && !binding.task.is_empty()
        && (1..=3600).contains(&remaining))
    .then_some(RuntimeIdentity {
        actor: claims.user_id,
        binding,
    })
}

/// The authenticated task identity carried by a verified task token.
pub struct TaskTokenIdentity {
    pub user_id: i64,
    #[allow(dead_code, reason = "part of the task-token identity contract")]
    pub task_id: i64,
    #[allow(dead_code, reason = "part of the task-token identity contract")]
    pub subtask_id: i64,
    #[allow(dead_code, reason = "part of the task-token identity contract")]
    pub user_name: String,
    /// `token_info.expire_at` (`payload["exp"]`, `0` when absent).
    pub expire_at: i64,
    pub project_group_execution: bool,
}

/// The token claim set.
///
/// `task_id`, `subtask_id`, `user_id` and `user_name` are required through
/// their deserialization type, matching the source's `[]` access; `exp` stays
/// optional and is additionally validated by `jsonwebtoken`.
#[derive(Debug, Deserialize)]
struct TaskTokenClaims {
    #[serde(rename = "type")]
    token_type: Option<String>,
    runtime_binding: Option<RuntimeBinding>,
    task_id: i64,
    subtask_id: i64,
    user_id: i64,
    user_name: String,
    exp: Option<i64>,
    #[serde(default)]
    project_group_execution: bool,
    device_manager_execution_id: Option<i64>,
    dispatch_id: Option<String>,
}

/// `extract_token_from_header`: the credential of a two-token
/// `Bearer <token>` header (`str.split()` collapses runs of whitespace and
/// drops empty tokens), or `None` for any other shape.
pub fn extract_token_from_header(authorization: &str) -> Option<&str> {
    let mut parts = authorization.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    scheme.eq_ignore_ascii_case("bearer").then_some(token)
}

/// `verify_task_token`: decode and validate the task token carried by an
/// `Authorization` header value. Any failure returns `None`.
pub fn verify(config: &AuthConfig, authorization: Option<&str>) -> Option<TaskTokenIdentity> {
    let token = extract_token_from_header(authorization?)?;
    verify_credential(config, token)
}

/// `verify_task_token` for an already extracted credential: the same decode,
/// `type=task_token` check, and required `task_id`/`subtask_id`/`user_id`/
/// `user_name` claims. Callers that receive a bare token (not an
/// `Authorization` header) still share this exact contract.
pub fn verify_credential(config: &AuthConfig, token: &str) -> Option<TaskTokenIdentity> {
    let claims = decode_task_token(config, token)?;
    if claims.token_type.as_deref() != Some(TASK_TOKEN_TYPE) {
        return None;
    }
    Some(TaskTokenIdentity {
        user_id: claims.user_id,
        task_id: claims.task_id,
        subtask_id: claims.subtask_id,
        user_name: claims.user_name,
        expire_at: claims.exp.unwrap_or(0),
        project_group_execution: claims.project_group_execution
            || claims.device_manager_execution_id.is_some()
            || claims
                .dispatch_id
                .as_deref()
                .is_some_and(|id| id.starts_with("collaboration-group:")),
    })
}

/// Verify an extracted MCP task token with PyJWT semantics and identify its signing key.
/// Legacy keys participate when the deployment configures them.
pub fn verify_mcp_task_token(
    config: &AuthConfig,
    token: &str,
) -> Result<(Value, usize), TaskTokenValidationError> {
    // The source checks the token purpose before running a signature check.
    // This only rules out non-task tokens. Authentication uses verified claims.
    let task_token = token
        .split('.')
        .nth(1)
        .and_then(|payload| URL_SAFE_NO_PAD.decode(payload).ok())
        .and_then(|payload| serde_json::from_slice::<Value>(&payload).ok())
        .is_some_and(|claims| claims.get("type").and_then(Value::as_str) == Some(TASK_TOKEN_TYPE));
    if !task_token {
        return Err(TaskTokenValidationError::Invalid);
    }
    decode_task_with_key_index(token, decoding_keys(config), algorithm(config))
}

/// Personal connection grants belong to the caller only in a personal execution.
pub fn verify_personal_connector(
    config: &AuthConfig,
    authorization: Option<&str>,
) -> Option<TaskTokenIdentity> {
    verify(config, authorization).filter(|identity| !identity.project_group_execution)
}

/// Decode a task token with the active key, then each legacy key.
fn decode_task_token(config: &AuthConfig, token: &str) -> Option<TaskTokenClaims> {
    let mut validation = Validation::new(algorithm(config));
    // python-jose/PyJWT defaults: signature and `exp` when present, no audience,
    // no required claims, and no leeway.
    validation.validate_aud = false;
    validation.validate_exp = true;
    validation.validate_nbf = true;
    validation.leeway = 0;
    validation.required_spec_claims.clear();
    decoding_keys(config).find_map(|key_bytes| {
        decode::<TaskTokenClaims>(token, &DecodingKey::from_secret(key_bytes), &validation)
            .ok()
            .map(|data| data.claims)
    })
}

/// Decode keys derived from the active key and legacy decode-only keys.
fn decoding_keys(config: &AuthConfig) -> impl Iterator<Item = &[u8]> {
    let active = config.jwt_key.as_str();
    let mut seen = HashSet::new();
    let legacy = config
        .legacy_jwt_keys
        .iter()
        .map(String::as_str)
        .filter(move |key| *key != active && seen.insert(*key));
    std::iter::once(active).chain(legacy).map(str::as_bytes)
}

/// Algorithm from settings (`ALGORITHM`, default `HS256`).
fn algorithm(config: &AuthConfig) -> Algorithm {
    match config.algorithm.as_str() {
        "HS384" => Algorithm::HS384,
        "HS512" => Algorithm::HS512,
        _ => Algorithm::HS256,
    }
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

    #[test]
    fn personal_runtime_expiry_follows_login_windows_across_the_hour() {
        let hour = 3600;
        let login = 21 * hour + 59 * 60 + 48;
        let end = login + hour;
        let expiry = login + 24 * hour;
        for now in [login, 22 * hour - 4, 22 * hour, end - 1] {
            assert_eq!(personal_runtime_expiry(now, end), expiry);
            assert_eq!(personal_runtime_expiry(now, end + hour), expiry);
        }
        assert_eq!(personal_runtime_expiry(end, end + hour), expiry + hour);
    }

    #[test]
    fn personal_runtime_token_uses_the_verified_account_without_task_delegation() {
        let config = config();
        let end = chrono::Utc::now().timestamp() + 3600;
        let token = create_personal_runtime_token(&config, 42, "account", end).unwrap();
        let identity = verify(&config, Some(&format!("Bearer {token}"))).unwrap();
        assert_eq!(identity.user_id, 42);
        assert_eq!(identity.user_name, "account");
        assert_eq!((identity.task_id, identity.subtask_id), (0, 0));
        assert!(identity.expire_at > chrono::Utc::now().timestamp());
    }

    fn token_for(claims: serde_json::Value) -> String {
        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret("test-key".as_bytes());
        jsonwebtoken::encode(&header, &claims, &key).unwrap()
    }

    fn task_claims() -> serde_json::Value {
        serde_json::json!({
            "task_id": 1606,
            "subtask_id": 9001,
            "user_id": 5831,
            "user_name": "example-user",
            "exp": 1893456000,
            "type": "task_token",
        })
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
        let identity = verify(&config(), Some(&format!("Bearer {token}"))).expect("valid token");
        assert_eq!(identity.user_id, 5831);
        assert_eq!(identity.task_id, 1606);
        assert_eq!(identity.subtask_id, 9001);
        assert_eq!(identity.user_name, "example-user");
        assert_eq!(identity.expire_at, 1893456000);
    }

    #[test]
    fn project_group_tokens_keep_task_authority_without_personal_connector_access() {
        for (claim, value) in [
            ("project_group_execution", serde_json::json!(true)),
            ("device_manager_execution_id", serde_json::json!(42)),
            (
                "dispatch_id",
                serde_json::json!("collaboration-group:42:assignment"),
            ),
        ] {
            let mut claims = task_claims();
            claims[claim] = value;
            let header = format!("Bearer {}", token_for(claims));
            assert!(verify(&config(), Some(&header)).is_some());
            assert!(verify_personal_connector(&config(), Some(&header)).is_none());
        }
        let personal = format!("Bearer {}", token_for(task_claims()));
        assert!(verify_personal_connector(&config(), Some(&personal)).is_some());
    }

    #[test]
    fn rejects_non_task_tokens_and_malformed_headers() {
        let mut session = task_claims();
        session["type"] = serde_json::json!("access");
        assert!(verify(&config(), Some(&format!("Bearer {}", token_for(session)))).is_none());

        assert!(verify(&config(), None).is_none());
        assert!(verify(&config(), Some("Bearer")).is_none());
        assert!(verify(&config(), Some("Bearer not-a-jwt")).is_none());
    }

    #[test]
    fn rejects_a_missing_required_claim_and_a_wrong_signature() {
        for claim in ["user_id", "task_id", "subtask_id", "user_name"] {
            let mut missing = task_claims();
            missing.as_object_mut().unwrap().remove(claim);
            assert!(
                verify(&config(), Some(&format!("Bearer {}", token_for(missing)))).is_none(),
                "missing {claim} must reject the token"
            );
        }

        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret(b"other-key");
        let forged = jsonwebtoken::encode(&header, &task_claims(), &key).unwrap();
        assert!(verify(&config(), Some(&format!("Bearer {forged}"))).is_none());
    }

    #[test]
    fn recovery_proof_is_not_an_access_token_and_requires_the_bound_device() {
        let config = config();
        let now = chrono::Utc::now().timestamp();
        let proof = |access_exp: i64, exp: i64| {
            token_for(serde_json::json!({
                "type":"runtime_renewal","actor":42,"access_exp":access_exp,"exp":exp,
                "binding":{"device":"worker","task":"running","execution":null}
            }))
        };
        let current = proof(now - 5, now + 300);
        assert!(verify_credential(&config, &current).is_none());
        assert!(recovery_identity(&config, &current, "other").is_none());
        assert_eq!(
            recovery_identity(&config, &current, "worker")
                .unwrap()
                .actor,
            42
        );
        assert!(recovery_identity(&config, &proof(now + 60, now + 600), "worker").is_none());
        assert!(recovery_identity(&config, &proof(now - 60, now - 30), "worker").is_none());
    }

    #[test]
    fn renewal_requires_current_device_binding_and_unexpired_window() {
        let config = config();
        let now = chrono::Utc::now().timestamp();
        let mut claims = serde_json::json!({
            "type": TASK_TOKEN_TYPE, "task_id": 0, "subtask_id": 0,
            "user_id": 42, "user_name": "initiator", "exp": now+120,
            "runtime_binding":{"device":"worker","task":"manager","execution":17}
        });
        let identity = |v: &Value| renewal_identity(&config, &token_for(v.clone()), "worker");
        let RuntimeIdentity { actor, binding } = identity(&claims).unwrap();
        assert_eq!((actor, binding.execution), (42, Some(17)));
        assert!(renewal_identity(&config, &token_for(claims.clone()), "other").is_none());
        for exp in [now - 1, now + 7200] {
            claims["exp"] = exp.into();
            assert!(identity(&claims).is_none());
        }
        claims["exp"] = (now + 120).into();
        claims["runtime_binding"] = Value::Null;
        assert!(identity(&claims).is_none());
    }

    #[test]
    fn expired_dispatch_reissues_for_the_same_initiator() {
        let config = config();
        let anchor = chrono::Utc::now().timestamp() - 25 * 3600;
        let expired = token_for(serde_json::json!({
            "type": TASK_TOKEN_TYPE, "task_id": 0, "subtask_id": 0,
            "user_id": 42, "user_name": "initiator",
            "exp": personal_runtime_expiry(anchor, anchor)
        }));
        assert!(verify_credential(&config, &expired).is_none());
        let fresh = create_personal_runtime_token(&config, 42, "initiator", anchor).unwrap();
        let identity = verify_credential(&config, &fresh).unwrap();
        assert_eq!(identity.user_id, 42);
        assert_eq!(identity.user_name, "initiator");
        assert!(identity.expire_at > chrono::Utc::now().timestamp());
    }

    #[test]
    fn rejects_an_expired_task_token() {
        let mut claims = task_claims();
        claims["exp"] = serde_json::json!(1);
        assert!(verify(&config(), Some(&format!("Bearer {}", token_for(claims)))).is_none());
    }

    #[test]
    fn falls_back_to_a_legacy_decode_key() {
        let mut config = config();
        config.legacy_jwt_keys = vec!["legacy-key".to_string()];
        let header = jsonwebtoken::Header::new(Algorithm::HS256);
        let key = EncodingKey::from_secret(b"legacy-key");
        let token = jsonwebtoken::encode(&header, &task_claims(), &key).unwrap();
        assert!(verify(&config, Some(&format!("Bearer {token}"))).is_some());
        let (identity, key_index) = verify_mcp_task_token(&config, &token).unwrap();
        assert_eq!(identity["user_id"], 5831);
        assert_eq!(key_index, 1);
        let (_, key_index) = verify_mcp_task_token(&config, &token_for(task_claims())).unwrap();
        assert_eq!(key_index, 0);
    }

    #[test]
    fn mcp_timestamp_errors_require_a_verified_task_signature() {
        let mut claims = task_claims();
        claims["exp"] = serde_json::Value::Null;
        let token = token_for(claims.clone());
        assert_eq!(
            verify_mcp_task_token(&config(), &token).err(),
            Some(TaskTokenValidationError::InvalidTimestampType)
        );

        let mut wrong_key = config();
        wrong_key.jwt_key = "other-key".to_string();
        assert_eq!(
            verify_mcp_task_token(&wrong_key, &token).err(),
            Some(TaskTokenValidationError::Invalid)
        );

        claims["type"] = serde_json::json!("skill_identity");
        assert_eq!(
            verify_mcp_task_token(&config(), &token_for(claims)).err(),
            Some(TaskTokenValidationError::Invalid)
        );
    }

    #[test]
    fn mcp_task_tokens_use_python_claim_shapes_and_validation_order() {
        let mut claims = task_claims();
        claims["exp"] = serde_json::json!("4102444800");
        claims["project_group_execution"] = Value::Null;
        assert!(verify_mcp_task_token(&config(), &token_for(claims.clone())).is_ok());

        claims["iat"] = Value::Null;
        claims["exp"] = serde_json::json!(1);
        claims["aud"] = serde_json::json!("other-service");
        assert_eq!(
            verify_mcp_task_token(&config(), &token_for(claims)).err(),
            Some(TaskTokenValidationError::InvalidTimestampType)
        );
    }
}
