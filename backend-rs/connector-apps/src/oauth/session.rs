// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Signed OAuth state and the shared Redis session contract.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::StatusCode;
use brz_redis::{Redis, SetExpiration, SetOptions};
use hmac::{Hmac, Mac};
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{FastApiError, config, detail, internal};
use crate::apps_installed::service::ConnectorApp;

const PREFIX: &str = "connector_oauth_session:";
const STATE_AUDIENCE: &str = "wegent-connector-oauth";
const TICKET_AUDIENCE: &str = "wegent-external-connector-authorization";
const TICKET_KEY_CONTEXT: &[u8] = b"wegent:external-connector-authorization:v1";

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum State {
    #[default]
    Pending,
    Declined,
    Success,
    #[serde(other)]
    Failed,
}

/// Redis is shared with the Python runtime across rolling upgrades.
#[derive(Deserialize, Serialize)]
pub(super) struct Session {
    #[serde(default)]
    pub status: State,
    pub app_id: i64,
    pub slug: String,
    pub user_id: i64,
    pub poll_token: String,
    pub nonce: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_verifier: Option<String>,
    #[serde(default)]
    pub oauth: String,
    #[serde(default)]
    pub wework_desktop: bool,
    #[serde(default)]
    pub external: bool,
    pub oauth_disconnect_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_registration_id: Option<i64>,
    /// An empty initial epoch is valid. Older registered sessions carry
    /// their epoch in the persisted client registration instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_epoch: Option<String>,
    /// Only deployment-managed registrations need to resolve a local client.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configured_epoch: Option<String>,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
}

impl Session {
    pub(super) fn matches_app(&self, app: &ConnectorApp) -> bool {
        let generation_matches = match self.configured_epoch.as_ref().or(self.app_epoch.as_ref()) {
            Some(epoch) => epoch == &app.oauth_epoch,
            // Registered callbacks also verify the persisted client against
            // this exact generation. Direct sessions have no such binding.
            None => self.is_dynamic() && self.oauth_registration_id.is_some(),
        };
        generation_matches
            && app.enabled
            && app.id == self.app_id
            && app.slug == self.slug
            && app.auth_type == "oauth2"
            && self.resource.as_ref() == Some(&app.mcp_url)
    }

    pub(super) fn is_dynamic(&self) -> bool {
        self.oauth == "dynamic"
    }

    pub(super) fn remaining(&self) -> u64 {
        self.expires_at.saturating_sub(now()).max(1) as u64
    }
}

pub(super) fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

pub(super) fn ttl() -> Result<u64, FastApiError> {
    match config::env_or_dotenv("CONNECTOR_OAUTH_SESSION_TTL_SECONDS") {
        Some(value) => value
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0 && i64::try_from(*value).is_ok())
            .ok_or_else(FastApiError::internal),
        None => Ok(600),
    }
}

pub(super) fn opaque_token<const BYTES: usize>() -> Result<String, FastApiError> {
    let mut bytes = [0; BYTES];
    getrandom::getrandom(&mut bytes).map_err(internal)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(super) fn session_id() -> Result<String, FastApiError> {
    wegent_identity::wework_auth_tokens::uuid4_hex()
}

fn valid_uuid(value: &str) -> bool {
    let unbraced = value
        .strip_prefix('{')
        .and_then(|value| value.strip_suffix('}'))
        .unwrap_or(value);
    let unprefixed = unbraced.strip_prefix("urn:uuid:").unwrap_or(unbraced);
    let mut size = 0;
    for ch in unprefixed.bytes().filter(|ch| *ch != b'-') {
        if !ch.is_ascii_hexdigit() {
            return false;
        }
        size += 1;
    }
    size == 32
}

pub(super) fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub(super) fn equal_secret(expected: &str, actual: &str) -> bool {
    // Compare fixed-length authentication digests via the MAC implementation's
    // constant-time verify operation.
    let mac = Hmac::<Sha256>::new_from_slice(b"wegent:connector-session:comparison")
        .expect("HMAC accepts keys of any length");
    let mut left = mac.clone();
    left.update(expected.as_bytes());
    let mut right = mac;
    right.update(actual.as_bytes());
    left.verify_slice(&right.finalize().into_bytes()).is_ok()
}

#[derive(Deserialize, Serialize)]
pub(super) struct Claims {
    sub: String,
    connector: String,
    pub session_id: String,
    nonce: String,
    aud: String,
    iat: i64,
    exp: i64,
}

fn secret() -> String {
    config::env_or_dotenv("CONNECTOR_OAUTH_STATE_SECRET")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| config::OidcConfig::from_env().state_key)
}

fn algorithm(auth: &config::AuthConfig) -> Option<Algorithm> {
    match auth.algorithm.as_str() {
        "HS256" => Some(Algorithm::HS256),
        "HS384" => Some(Algorithm::HS384),
        "HS512" => Some(Algorithm::HS512),
        _ => None,
    }
}

pub(super) fn sign(
    auth: &config::AuthConfig,
    id: &str,
    session: &Session,
    issued_at: i64,
) -> Result<String, FastApiError> {
    let algorithm = algorithm(auth).ok_or_else(FastApiError::internal)?;
    let claims = Claims {
        sub: session.user_id.to_string(),
        connector: session.slug.clone(),
        session_id: id.to_owned(),
        nonce: session.nonce.clone(),
        aud: STATE_AUDIENCE.to_owned(),
        iat: issued_at,
        exp: session.expires_at,
    };
    encode(
        &Header::new(algorithm),
        &claims,
        &EncodingKey::from_secret(secret().as_bytes()),
    )
    .map_err(internal)
}

pub(super) fn verify(auth: &config::AuthConfig, token: &str) -> Result<Claims, FastApiError> {
    let invalid = || {
        detail(
            StatusCode::BAD_REQUEST,
            "Invalid or expired connector OAuth state",
        )
    };
    let algorithm = algorithm(auth).ok_or_else(invalid)?;
    let mut rules = Validation::new(algorithm);
    rules.leeway = 0;
    rules.set_audience(&[STATE_AUDIENCE]);
    rules.set_required_spec_claims(&["exp", "sub", "aud"]);
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret().as_bytes()),
        &rules,
    )
    .map(|token| token.claims)
    .map_err(|_| invalid())
}

pub(super) fn correlate(claims: &Claims, session: &Session) -> Result<(), FastApiError> {
    if claims.connector != session.slug
        || claims.sub.parse::<i64>().ok() != Some(session.user_id)
        || !equal_secret(&session.nonce, &claims.nonce)
    {
        return Err(detail(
            StatusCode::BAD_REQUEST,
            "Connector OAuth state does not match the session",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
pub(super) struct Ticket {
    user_id: i64,
    app_id: i64,
    slug: String,
    exp: i64,
}

pub(super) fn authorize_ticket(
    auth: &config::AuthConfig,
    ticket: &str,
    app: &ConnectorApp,
    user_id: i64,
) -> Result<(), FastApiError> {
    let mut mac = Hmac::<Sha256>::new_from_slice(auth.jwt_key.as_bytes()).map_err(internal)?;
    mac.update(TICKET_KEY_CONTEXT);
    let key = mac.finalize().into_bytes();
    let mut rules = Validation::new(Algorithm::HS256);
    rules.leeway = 0;
    rules.set_audience(&[TICKET_AUDIENCE]);
    rules.set_required_spec_claims(&["exp", "aud"]);
    let invalid = || {
        detail(
            StatusCode::BAD_REQUEST,
            "Connector authorization link is invalid or expired",
        )
    };
    let claims = decode::<Ticket>(ticket, &DecodingKey::from_secret(&key), &rules)
        .map_err(|_| invalid())?
        .claims;
    if claims.exp <= now() {
        return Err(invalid());
    }
    if claims.user_id != user_id {
        return Err(FastApiError::forbidden(
            "Connector authorization link belongs to another user",
        ));
    }
    if claims.app_id != app.id || claims.slug != app.slug {
        return Err(detail(
            StatusCode::BAD_REQUEST,
            "Connector authorization link does not match this app",
        ));
    }
    Ok(())
}

pub(super) async fn read(redis: Option<&impl Redis>, id: &str) -> Result<Session, FastApiError> {
    if !valid_uuid(id) {
        return Err(detail(
            StatusCode::BAD_REQUEST,
            "Invalid connector authorization session",
        ));
    }
    let missing =
        || FastApiError::not_found("Connector authorization session expired or was not found");
    let redis = redis.ok_or_else(missing)?;
    let payload: Option<String> = redis.get(format!("{PREFIX}{id}")).await.unwrap_or_default();
    payload
        .and_then(|payload| serde_json::from_str(&payload).ok())
        .ok_or_else(missing)
}

pub(super) async fn write(
    redis: Option<&impl Redis>,
    id: &str,
    session: &Session,
    ttl: u64,
    create: bool,
) -> Result<(), FastApiError> {
    let failure = || {
        detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            if create {
                "Failed to create connector authorization session"
            } else {
                "Failed to update connector authorization session"
            },
        )
    };
    let redis = redis.ok_or_else(failure)?;
    let payload = serde_json::to_string(session).map_err(internal)?;
    let options = SetOptions::default().with_expiration(SetExpiration::Seconds(ttl));
    if redis
        .set_with(format!("{PREFIX}{id}"), payload, options)
        .await
        .unwrap_or(false)
    {
        Ok(())
    } else {
        Err(failure())
    }
}

pub(super) async fn claim_callback(
    redis: &impl Redis,
    id: &str,
    session: &Session,
) -> Result<(), FastApiError> {
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Seconds(session.remaining()))
        .if_absent();
    if !redis
        .set_with(format!("{PREFIX}{id}:callback"), "true", options)
        .await
        .unwrap_or(false)
    {
        return Err(detail(
            StatusCode::CONFLICT,
            "Connector authorization callback is already being processed",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_rfc_7636_and_constant_time_token_comparison() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert!(equal_secret("poll-token", "poll-token"));
        assert!(!equal_secret("poll-token", "poll-tokem"));
    }

    #[test]
    fn session_ids_match_python_uuid4_format() {
        let id = session_id().unwrap();
        assert_eq!(id.len(), 36);
        assert_eq!(id.as_bytes()[14], b'4');
        assert!(valid_uuid(&id));
        assert!(!valid_uuid("missing"));
    }

    #[test]
    fn state_is_signed_and_bound_to_the_session_nonce_and_user() {
        let auth = config::AuthConfig {
            jwt_key: "test-session-signing-key".into(),
            legacy_jwt_keys: vec![],
            algorithm: "HS256".into(),
        };
        let mut stored: Session = serde_json::from_value(serde_json::json!({
            "app_id": 34, "slug": "example", "user_id": 12, "poll_token": "poll",
            "nonce": "original", "expires_at": now() + 60
        }))
        .unwrap();
        let id = session_id().unwrap();
        let signed = sign(&auth, &id, &stored, now()).unwrap();
        let claims = verify(&auth, &signed).unwrap();
        assert_eq!(claims.session_id, id);
        assert!(correlate(&claims, &stored).is_ok());
        stored.user_id += 1;
        assert!(correlate(&claims, &stored).is_err());
        stored.user_id -= 1;
        stored.nonce.push('1');
        assert!(correlate(&claims, &stored).is_err());
    }
}
