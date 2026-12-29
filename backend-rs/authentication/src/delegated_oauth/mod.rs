// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Incremental model authorization for registered OAuthClient resources.
//! No session token or provider credential crosses this boundary.

mod authorization;
mod reviews;
mod token;
mod usage;
pub(crate) use token::pkce;

use crate::{
    auth::{AdminUser, SessionUser},
    http_compat::FastApiError,
};
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlService};
use brz_redis::RedisService;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_identity::{
    flexible_auth::hex_sha256,
    model_delegation::{ACCESS_PREFIX, GRANT, REVIEW},
};

const SCOPE: &str = "userinfo.read models.invoke";
type Result<T> = std::result::Result<T, FastApiError>;

fn internal<T>(_: T) -> FastApiError {
    FastApiError::unhandled()
}

fn invalid(code: &str) -> FastApiError {
    let status = if code == "invalid_token" {
        StatusCode::UNAUTHORIZED
    } else {
        StatusCode::BAD_REQUEST
    };
    FastApiError::json_body(status, json!({"error":code})).with_header("cache-control", "no-store")
}

fn nonce() -> Result<String> {
    let token = wegent_identity::random_token_urlsafe(32);
    if token.is_empty() {
        return Err(FastApiError::internal());
    }
    Ok(token)
}

fn private(body: Value) -> Result<HttpResponse<Value>> {
    HttpResponse::new(body)
        .header("cache-control", "no-store")
        .map_err(internal)
}

#[derive(FromMysqlRow)]
struct Client {
    version: String,
    name: String,
    developer: String,
    purpose: String,
    config: String,
}

impl Client {
    fn spec(&self) -> Result<Value> {
        serde_json::from_str(&self.config).map_err(internal)
    }
}

async fn client(mysql: &MysqlService, id: &str) -> Result<Client> {
    mysql
        .fetch_optional(
            format!(
                "SELECT CAST(a.version AS CHAR) version,k.name,owner.user_name developer,a.purpose,
        CAST(JSON_EXTRACT(k.json,'$.spec') AS CHAR) config {REVIEW}
        WHERE a.status='approved' AND a.client_id=?"
            ),
            (id,),
        )
        .await
        .map_err(internal)?
        .ok_or_else(|| invalid("invalid_client"))
}
