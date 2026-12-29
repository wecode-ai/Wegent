// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! External identity grants use the same OAuthClient CRDs as delegated OAuth,
//! but have a separate scope, consent cache and token lifecycle.
mod authorization;
mod jwt;
mod token;

use crate::{auth::SessionUser, http_compat::FastApiError, oauth_clients::random};
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlService};
use brz_redis::{Redis, RedisService};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_identity::{flexible_auth::hex_sha256, wework_auth_tokens::uuid4_hex};

const SCOPE: &str = "userinfo.read";
const AUDIENCE: &str = "wegent-userinfo";
type Result<T> = std::result::Result<T, FastApiError>;

pub(crate) fn issuer_url() -> &'static str {
    static ISSUER: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ISSUER.get_or_init(|| {
        let prefix =
            wegent_backend_config::env_or_dotenv("API_PREFIX").unwrap_or_else(|| "/api".into());
        format!(
            "{}{prefix}",
            wegent_backend_config::public_base_url().trim_end_matches('/')
        )
    })
}

fn internal<T>(_: T) -> FastApiError {
    FastApiError::unhandled()
}

#[derive(Debug)]
struct Failure {
    status: StatusCode,
    code: &'static str,
    description: String,
}

impl Failure {
    fn new(status: StatusCode, code: &'static str, description: impl Into<String>) -> Self {
        Self {
            status,
            code,
            description: description.into(),
        }
    }
    fn invalid(description: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request", description)
    }
    fn response(self) -> FastApiError {
        let mut response = FastApiError::json_body(
            self.status,
            json!({"error":self.code,"error_description":self.description}),
        )
        .with_header("cache-control", "no-store")
        .with_header("pragma", "no-cache");
        if self.status == StatusCode::UNAUTHORIZED {
            let challenge = if self.code == "invalid_client" {
                r#"Basic realm="oauth", error="invalid_client""#.to_owned()
            } else {
                let description = self.description.replace('\\', "\\\\").replace('"', "\\\"");
                format!(
                    r#"Bearer realm="userinfo", error="{}", error_description="{description}""#,
                    self.code
                )
            };
            response = response.with_header("www-authenticate", challenge);
        }
        response
    }
}

fn invalid_client(message: &str) -> FastApiError {
    Failure::new(StatusCode::UNAUTHORIZED, "invalid_client", message).response()
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ClientType {
    Public,
    Confidential,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reference {
    kind_id: i64,
}

fn enabled() -> bool {
    true
}
fn access_ttl() -> i64 {
    3600
}
fn refresh_ttl() -> i64 {
    2592000
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Client {
    client_id: String,
    client_type: ClientType,
    client_secret_hash: Option<String>,
    redirect_uris: Vec<String>,
    token_issuer_ref: Reference,
    #[serde(default = "access_ttl")]
    access_ttl_seconds: i64,
    #[serde(default = "refresh_ttl")]
    refresh_ttl_seconds: i64,
    #[serde(default = "enabled")]
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Issuer {
    issuer: String,
    audience: String,
    max_ttl_seconds: i64,
    signing_key_ref: Reference,
    #[serde(default = "enabled")]
    enabled: bool,
}

#[derive(FromMysqlRow)]
struct ClientRow {
    id: i64,
    client_spec: String,
    issuer_spec: Option<String>,
}

struct Registration {
    id: i64,
    client: Client,
    issuer: Option<Issuer>,
}

impl Registration {
    fn validated_issuer(&self) -> std::result::Result<&Issuer, Failure> {
        let issuer = self
            .issuer
            .as_ref()
            .ok_or_else(|| Failure::invalid("TokenIssuer is unavailable"))?;
        if issuer.audience != AUDIENCE {
            return Err(Failure::invalid(format!(
                "TokenIssuer audience must be '{AUDIENCE}'"
            )));
        }
        if issuer.issuer != issuer_url() {
            return Err(Failure::invalid(format!(
                "TokenIssuer issuer must be '{}'",
                issuer_url()
            )));
        }
        if self.client.access_ttl_seconds > issuer.max_ttl_seconds {
            return Err(Failure::invalid(
                "OAuth access token TTL exceeds TokenIssuer maximum",
            ));
        }
        Ok(issuer)
    }
}

// Keep the client even if its issuer is unavailable. Only a registered
// callback on an active client can receive a redirected OAuth error.
async fn registration(mysql: &MysqlService, id: &str) -> Result<Registration> {
    let row: Option<ClientRow> = mysql
        .fetch_optional(
            "SELECT c.id,CAST(c.json->'$.spec' AS CHAR) client_spec,
         CAST(i.json->'$.spec' AS CHAR) issuer_spec FROM kinds c
         LEFT JOIN kinds i ON i.id=CAST(c.json->>'$.spec.tokenIssuerRef.kindId' AS UNSIGNED)
         AND i.user_id=0 AND i.kind='TokenIssuer' AND i.namespace='system' AND i.is_active=1
         WHERE c.kind='OAuthClient' AND c.namespace='system' AND c.is_active=1
         AND BINARY (c.json->>'$.spec.clientId')=? LIMIT 1",
            (id,),
        )
        .await
        .map_err(internal)?;
    let invalid = || invalid_client("OAuth client is invalid");
    let row = row.ok_or_else(invalid)?;
    let client: Client = serde_json::from_str(&row.client_spec).map_err(internal)?;
    if !client.enabled || client.client_id != id {
        return Err(invalid());
    }
    if !(60..=3600).contains(&client.access_ttl_seconds)
        || !(3600..=7776000).contains(&client.refresh_ttl_seconds)
        || client.token_issuer_ref.kind_id <= 0
        || !(1..=20).contains(&client.redirect_uris.len())
    {
        return Err(FastApiError::unhandled());
    }
    Ok(Registration {
        id: row.id,
        client,
        issuer: row
            .issuer_spec
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(internal)?,
    })
}
