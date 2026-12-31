// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_redis::Redis;
use url::Url;

#[derive(Serialize, Deserialize)]
pub(super) struct Grant {
    pub id: i64,
    pub user_id: i32,
    #[serde(default)]
    pub deadline: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Request {
    pub client_id: String,
    pub version: String,
    pub redirect_uri: String,
    pub challenge: String,
    state: String,
    pub grant: Option<Grant>,
}

fn cache(redis: Option<&RedisService>) -> Result<&RedisService> {
    redis.ok_or_else(|| {
        FastApiError::detail(StatusCode::SERVICE_UNAVAILABLE, "OAuth storage unavailable")
    })
}

async fn store(redis: Option<&RedisService>, kind: &str, request: &Request) -> Result<String> {
    let id = format!("model_{}", nonce()?);
    let key = format!("oauth:{kind}:{}", hex_sha256(id.as_bytes()));
    cache(redis)?
        .set_ex(
            key.as_str(),
            300,
            serde_json::to_string(request).map_err(internal)?,
        )
        .await
        .map_err(internal)?;
    Ok(id)
}

pub(super) async fn read(
    redis: Option<&RedisService>,
    kind: &str,
    id: &str,
    consume: bool,
) -> Result<Request> {
    let key = format!("oauth:{kind}:{}", hex_sha256(id.as_bytes()));
    let redis = cache(redis)?;
    let raw: Option<String> = redis.get(&key).await.map_err(internal)?;
    let raw = raw.ok_or_else(|| invalid("invalid_grant"))?;
    // Only the winner of DEL may decide a request or redeem a code.
    if consume && redis.del(key.as_str()).await.map_err(internal)? != 1 {
        return Err(invalid("invalid_grant"));
    }
    serde_json::from_str(&raw).map_err(internal)
}

fn callback(spec: &Value, uri: &str) -> Result<Url> {
    let url = Url::parse(uri).map_err(|_| invalid("invalid_request"))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url
            .query_pairs()
            .any(|(k, _)| matches!(&*k, "code" | "state" | "error" | "iss"))
        || !spec["redirectUris"]
            .as_array()
            .is_some_and(|uris| uris.iter().any(|v| v == uri))
    {
        return Err(invalid("invalid_request"));
    }
    Ok(url)
}

#[derive(Deserialize)]
struct AuthorizationQuery {
    client_id: String,
    redirect_uri: String,
    response_type: String,
    scope: String,
    state: String,
    code_challenge: String,
    code_challenge_method: String,
}

#[brz_http_server::get("/api/external/oauth/delegated/authorize",access=public,api_log=false)]
async fn authorize(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(frontend_url)] frontend_url: &str,
    query: brz_http_server::Query<AuthorizationQuery>,
) -> Result<brz_http_server::Redirect> {
    let AuthorizationQuery {
        client_id,
        redirect_uri,
        response_type,
        scope,
        state,
        code_challenge,
        code_challenge_method,
    } = query.0;
    if response_type != "code"
        || state.is_empty()
        || state.len() > 1024
        || code_challenge_method != "S256"
        || !URL_SAFE_NO_PAD
            .decode(&code_challenge)
            .is_ok_and(|v| v.len() == 32)
    {
        return Err(invalid("invalid_request"));
    }
    if scope != SCOPE && scope != "models.invoke userinfo.read" {
        return Err(invalid("invalid_scope"));
    }
    let client = client(mysql, &client_id).await?;
    callback(&client.spec()?, &redirect_uri)?;
    let request = Request {
        client_id,
        version: client.version,
        redirect_uri,
        challenge: code_challenge,
        state,
        grant: None,
    };
    let id = store(redis.as_ref(), "request", &request).await?;
    Ok(brz_http_server::Redirect::found(format!(
        "{}/auth/oauth/authorize?request_id={id}",
        frontend_url.trim_end_matches('/')
    )))
}

async fn current(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    id: &str,
    consume: bool,
) -> Result<(Request, Client)> {
    let request = read(redis, "request", id, consume).await?;
    let client = client(mysql, &request.client_id).await?;
    if client.version != request.version {
        return Err(invalid("invalid_grant"));
    }
    Ok((request, client))
}

#[brz_http_server::get("/api/external/oauth/delegated/requests/:id", api_log = false)]
async fn preview(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[auth] _user: SessionUser,
    id: String,
) -> Result<HttpResponse<Value>> {
    let (request, client) = current(mysql, redis.as_ref(), &id, false).await?;
    private(
        json!({"request_id":id,"client_id":request.client_id,"client_name":client.name,
        "developer":client.developer,"purpose":client.purpose,"long_lived":client.spec()?["longLivedModelGrant"]==true,"scope":SCOPE,"redirect_uri":request.redirect_uri}),
    )
}

#[brz_http_server::post(
    "/api/external/oauth/delegated/requests/:id/:decision",
    api_log = false
)]
async fn consent(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[auth] user: wegent_identity::auth::DirectAccountSession,
    id: String,
    decision: String,
) -> Result<HttpResponse<Value>> {
    if decision == "resume" {
        let (mut request, client) = current(mysql, redis.as_ref(), &id, false).await?;
        // Long consent survives individual session expiry. Short grants retain the original deadline.
        let existing: Option<(i64, String)> = mysql
            .fetch_optional(
                "SELECT g.id,CAST(IF(g.cleanup_after='9999-12-31 23:59:59',g.cleanup_after,s.refresh_until) AS CHAR) FROM oauth_model_grants g
             LEFT JOIN oauth_model_sessions s ON s.grant_id=g.id
             WHERE g.user_id=? AND g.review_version=? AND (g.cleanup_after='9999-12-31 23:59:59' OR s.refresh_until>UTC_TIMESTAMP())
             ORDER BY s.refresh_until DESC LIMIT 1",
                (user.0.id, client.version.as_str()),
            )
            .await
            .map_err(internal)?;
        let Some((grant_id, deadline)) = existing else {
            return private(
                json!({"request_id":id,"client_id":request.client_id,"client_name":client.name,
            "developer":client.developer,"purpose":client.purpose,"long_lived":client.spec()?["longLivedModelGrant"]==true,"scope":SCOPE,"redirect_uri":request.redirect_uri}),
            );
        };
        request = read(redis.as_ref(), "request", &id, true).await?;
        request.grant = Some(Grant {
            id: grant_id,
            user_id: user.0.id,
            deadline: Some(deadline),
        });
        let mut url = callback(&client.spec()?, &request.redirect_uri)?;
        let code = store(redis.as_ref(), "code", &request).await?;
        url.query_pairs_mut()
            .append_pair("code", &code)
            .append_pair("state", &request.state);
        return private(json!({"redirect_url":url.as_str()}));
    }
    if !matches!(decision.as_str(), "approve" | "deny") {
        return Err(invalid("invalid_request"));
    }
    let (mut request, client) = current(mysql, redis.as_ref(), &id, true).await?;
    let mut url = callback(&client.spec()?, &request.redirect_uri)?;
    if decision == "approve" {
        // Bind even unredeemed codes to the same revocable grant. The extra
        // five minutes cover the code lifetime before the 30-day session starts.
        let grant = mysql
            .execute(
                "INSERT INTO oauth_model_grants(user_id,review_version,cleanup_after)
             VALUES(?,?,IF(?,'9999-12-31 23:59:59',UTC_TIMESTAMP()+INTERVAL 30 DAY+INTERVAL 5 MINUTE)) AS incoming
             ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(oauth_model_grants.id),
               cleanup_after=IF(oauth_model_grants.user_id=incoming.user_id
                 AND oauth_model_grants.review_version=incoming.review_version,
                 incoming.cleanup_after,oauth_model_grants.cleanup_after)",
                (user.0.id, client.version.as_str(),client.spec()?["longLivedModelGrant"]==true),
            )
            .await
            .map_err(internal)?;
        // Bind the code to the consenting account independently of the upsert result.
        request.grant = Some(Grant {
            id: grant.last_insert_id as i64,
            user_id: user.0.id,
            deadline: None,
        });
        let code = store(redis.as_ref(), "code", &request).await?;
        url.query_pairs_mut().append_pair("code", &code);
    } else {
        url.query_pairs_mut().append_pair("error", "access_denied");
    }
    url.query_pairs_mut().append_pair("state", &request.state);
    private(json!({"redirect_url":url.as_str()}))
}
