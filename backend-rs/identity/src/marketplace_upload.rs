// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::http_compat::FastApiError;
use brz_http_server::StatusCode;

fn db_error<T>(_: T) -> FastApiError {
    FastApiError::unhandled()
}

#[derive(Clone, Copy)]
pub enum Marketplace {
    Plugin,
    SmartApp,
}
impl Marketplace {
    fn kind(self) -> &'static str {
        match self {
            Self::Plugin => "plugin",
            Self::SmartApp => "smart_app",
        }
    }
    fn resource(self) -> &'static str {
        match self {
            Self::Plugin => "plugins",
            Self::SmartApp => "smart-apps",
        }
    }
}
use crate::config::{AuthConfig, env_or_dotenv};
use crate::{jwt_compat::decode_jose, random_token_urlsafe, wework_auth_tokens::sign_ordered_jwt};
use chrono::{Duration, SecondsFormat, Utc};
use jsonwebtoken::Algorithm;

const PURPOSE: &str = "marketplace_submission_artifact_upload";

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Submission {
    kind: String,
    submission_id: i64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Publication {
    request_id: i64,
    revision: i64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Ticket<T> {
    #[serde(flatten)]
    scope: T,
    user_id: i64,
    purpose: String,
    nonce: String,
    iat: i64,
    exp: i64,
}

fn algorithm(auth: &AuthConfig) -> Result<Algorithm, FastApiError> {
    auth.algorithm.parse().map_err(db_error)
}

pub async fn issue_upload(
    market: Marketplace,
    submission_id: i64,
    user_id: i64,
) -> Result<(String, String), FastApiError> {
    issue(
        Submission {
            kind: market.kind().into(),
            submission_id,
        },
        user_id,
        PURPOSE,
        format!("{}/submissions/{submission_id}", market.resource()),
    )
}

const PUBLICATION_PURPOSE: &str = "plugin_publication_artifact_upload";

pub fn issue_publication(
    request_id: i64,
    revision: i64,
    user_id: i64,
) -> Result<(String, String), FastApiError> {
    issue(
        Publication {
            request_id,
            revision,
        },
        user_id,
        PUBLICATION_PURPOSE,
        format!("plugins/publication-requests/{request_id}/revisions/{revision}"),
    )
}

fn issue(
    scope: impl serde::Serialize,
    user_id: i64,
    purpose: &str,
    path: String,
) -> Result<(String, String), FastApiError> {
    let auth = AuthConfig::from_env();
    let now = Utc::now();
    let expires = now
        + Duration::seconds(
            env_or_dotenv("PLUGIN_PACKAGE_URL_EXPIRES_SECONDS")
                .and_then(|v| v.parse().ok())
                .unwrap_or(600),
        );
    let nonce = random_token_urlsafe(16);
    if nonce.is_empty() {
        return Err(FastApiError::internal());
    }
    let ticket = Ticket {
        scope,
        user_id,
        purpose: purpose.into(),
        nonce,
        iat: now.timestamp(),
        exp: expires.timestamp(),
    };
    // python-jose signs a sorted header and the claims in insertion order.
    if !matches!(
        algorithm(&auth)?,
        Algorithm::HS256 | Algorithm::HS384 | Algorithm::HS512
    ) {
        return Err(FastApiError::internal());
    }
    let payload = serde_json::to_string(&ticket).map_err(db_error)?;
    let token = sign_ordered_jwt(&auth.jwt_key, &auth.algorithm, &payload)?;
    let base = env_or_dotenv("WEGENT_BACKEND_PUBLIC_URL").unwrap_or_default();
    let base = base.trim().trim_end_matches('/');
    let allowed = url::Url::parse(base).is_ok_and(|url| {
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    });
    let base = if allowed { base } else { "" };
    let prefix = env_or_dotenv("API_PREFIX").unwrap_or_else(|| "/api".to_string());
    Ok((
        format!(
            "{base}{}/{path}/artifact?token={token}",
            prefix.trim_end_matches('/'),
        ),
        expires.to_rfc3339_opts(
            if expires.timestamp_subsec_micros() == 0 {
                SecondsFormat::Secs
            } else {
                SecondsFormat::Micros
            },
            true,
        ),
    ))
}

fn verify_ticket<T: serde::de::DeserializeOwned>(
    token: &str,
    purpose: &str,
    matches_scope: impl FnOnce(T) -> bool,
    error: &'static str,
) -> Result<i64, FastApiError> {
    let auth = AuthConfig::from_env();
    // Verify the signature with the active key, then evaluate expiry on the request clock.
    let ticket = decode_jose::<Ticket<T>>(token, [auth.jwt_key.as_bytes()], algorithm(&auth)?);
    if let Some(ticket) = ticket
        && ticket.purpose == purpose
        && !ticket.nonce.is_empty()
        && matches_scope(ticket.scope)
    {
        return Ok(ticket.user_id);
    }
    Err(FastApiError::detail(StatusCode::FORBIDDEN, error))
}

pub fn verify(market: Marketplace, token: &str, id: i64) -> Result<i64, FastApiError> {
    verify_ticket(
        token,
        PURPOSE,
        |v: Submission| v.kind == market.kind() && v.submission_id == id,
        match market {
            Marketplace::Plugin => "Invalid or expired plugin upload link",
            Marketplace::SmartApp => "Invalid or expired Smart app upload link",
        },
    )
}

pub fn verify_publication(
    token: &str,
    request_id: i64,
    revision: i64,
) -> Result<i64, FastApiError> {
    verify_ticket(
        token,
        PUBLICATION_PURPOSE,
        |v: Publication| v.request_id == request_id && v.revision == revision,
        "Invalid or expired publication upload link",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn issued_ticket_is_scoped_to_one_submission() {
        let (url, expires) = issue_upload(Marketplace::Plugin, 7, 42).await.unwrap();
        assert!(expires.ends_with('Z'));
        let token = url.split_once("?token=").unwrap().1;
        assert_eq!(verify(Marketplace::Plugin, token, 7).unwrap(), 42);
        assert!(verify(Marketplace::SmartApp, token, 7).is_err());
        assert!(verify(Marketplace::Plugin, token, 8).is_err());
        assert!(verify(Marketplace::Plugin, "invalid", 7).is_err());
        assert!(verify(Marketplace::Plugin, &format!("{token}x"), 7).is_err());
    }

    #[test]
    fn publication_ticket_binds_both_request_and_revision() {
        let (url, _) = issue_publication(7, 2, 42).unwrap();
        let (path, token) = url.split_once("?token=").unwrap();
        assert!(path.ends_with("/plugins/publication-requests/7/revisions/2/artifact"));
        assert_eq!(verify_publication(token, 7, 2).unwrap(), 42);
        assert!(verify_publication(token, 7, 3).is_err());
        assert!(verify_publication(token, 8, 2).is_err());
        assert!(verify(Marketplace::Plugin, token, 7).is_err());
    }

    #[test]
    fn valid_signature_does_not_override_expiry() {
        let auth = AuthConfig::from_env();
        let payload = Ticket {
            scope: Submission {
                kind: "plugin".into(),
                submission_id: 7,
            },
            user_id: 42,
            purpose: PURPOSE.into(),
            nonce: "fixture".into(),
            iat: 1,
            exp: 601,
        };
        let signed = sign_ordered_jwt(
            &auth.jwt_key,
            &auth.algorithm,
            &serde_json::to_string(&payload).unwrap(),
        )
        .unwrap();
        assert!(verify(Marketplace::Plugin, &signed, 7).is_err());
        let expired = Ticket {
            scope: Publication {
                request_id: 7,
                revision: 2,
            },
            purpose: PUBLICATION_PURPOSE.into(),
            user_id: payload.user_id,
            nonce: payload.nonce,
            iat: payload.iat,
            exp: payload.exp,
        };
        let token = sign_ordered_jwt(
            &auth.jwt_key,
            &auth.algorithm,
            &serde_json::to_string(&expired).unwrap(),
        )
        .unwrap();
        assert_eq!(
            verify_publication(&token, 7, 2).unwrap_err().status(),
            StatusCode::FORBIDDEN
        );
    }
}
