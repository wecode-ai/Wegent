// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

type Form = BTreeMap<String, String>;

fn form(content_type: Option<&str>, auth: Option<&str>, body: &[u8]) -> Result<Form> {
    if body.len() > 16384
        || !content_type
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("application/x-www-form-urlencoded")
    {
        return Err(invalid("invalid_request"));
    }
    let mut fields = Form::new();
    for (key, value) in url::form_urlencoded::parse(body) {
        if fields
            .insert(key.into_owned(), value.into_owned())
            .is_some()
        {
            return Err(invalid("invalid_request"));
        }
    }
    if let Some(auth) = auth {
        let encoded = auth
            .strip_prefix("Basic ")
            .ok_or_else(|| invalid("invalid_client"))?;
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| invalid("invalid_client"))?;
        let text = std::str::from_utf8(&bytes).map_err(|_| invalid("invalid_client"))?;
        let (id, secret) = text
            .split_once(':')
            .ok_or_else(|| invalid("invalid_client"))?;
        if fields.insert("client_id".into(), id.into()).is_some()
            || fields
                .insert("client_secret".into(), secret.into())
                .is_some()
        {
            return Err(invalid("invalid_client"));
        }
    }
    Ok(fields)
}

fn field<'a>(fields: &'a Form, key: &str) -> Result<&'a str> {
    fields
        .get(key)
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("invalid_request"))
}

async fn authenticate(mysql: &MysqlService, fields: &Form) -> Result<Client> {
    let client = client(mysql, field(fields, "client_id")?).await?;
    let spec = client.spec()?;
    match (spec["clientType"].as_str(), fields.get("client_secret")) {
        (Some("public"), None) => Ok(client),
        (Some("confidential"), Some(secret))
            if spec["clientSecretHash"] == hex_sha256(secret.as_bytes()) =>
        {
            Ok(client)
        }
        _ => Err(invalid("invalid_client")),
    }
}

pub(crate) fn pkce(verifier: &str, challenge: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
        && wegent_identity::internal_auth::constant_time_eq(
            URL_SAFE_NO_PAD
                .encode(Sha256::digest(verifier.as_bytes()))
                .as_bytes(),
            challenge.as_bytes(),
        )
}

#[brz_http_server::post("/api/external/oauth/delegated/token",access=public,api_log=false)]
async fn token(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[header("authorization")] auth: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<Value>> {
    let fields = form(content_type, auth, body)?;
    let client = authenticate(mysql, &fields).await?;
    if fields.get("scope").is_some_and(|s| s != SCOPE) {
        return Err(invalid("invalid_scope"));
    }
    let access = format!("{ACCESS_PREFIX}{}", nonce()?);
    let refresh = format!("wgmr_{}", nonce()?);
    let ah = hex_sha256(access.as_bytes());
    let rh = hex_sha256(refresh.as_bytes());
    let lifetime = match field(&fields, "grant_type")? {
        "authorization_code" => {
            exchange(mysql, redis.as_ref(), &fields, &client, &ah, &rh).await?;
            remaining(mysql, &ah).await?
        }
        "refresh_token" => rotate(mysql, &fields, &client, &ah, &rh).await?,
        _ => return Err(invalid("unsupported_grant_type")),
    };
    private(json!({
        "access_token": access, "refresh_token": refresh,
        "token_type": "Bearer", "expires_in": lifetime, "scope": SCOPE
    }))
}

async fn exchange(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    fields: &Form,
    client: &Client,
    access: &str,
    refresh: &str,
) -> Result<()> {
    let request = authorization::read(redis, "code", field(fields, "code")?, true).await?;
    if request.version != client.version
        || request.client_id != field(fields, "client_id")?
        || request.redirect_uri != field(fields, "redirect_uri")?
        || !pkce(field(fields, "code_verifier")?, &request.challenge)
    {
        return Err(invalid("invalid_grant"));
    }
    let grant = request.grant.ok_or_else(|| invalid("invalid_grant"))?;
    // Revoked sessions lose their parent immediately. Reclaim their hashes in
    // bounded batches at expiry, independent of the number of devices revoked.
    mysql.execute(
        "DELETE FROM oauth_model_sessions WHERE refresh_until<=UTC_TIMESTAMP() ORDER BY refresh_until LIMIT 32", ()
    ).await.map_err(internal)?;
    mysql.execute(
        "DELETE FROM oauth_model_grants WHERE cleanup_after<=UTC_TIMESTAMP() ORDER BY cleanup_after LIMIT 32", ()
    ).await.map_err(internal)?;
    let deadline = grant.deadline.as_deref();

    let issued = mysql.execute(
        "INSERT INTO oauth_model_sessions(grant_id,access_hash,refresh_hash,expires_at,refresh_until)
         SELECT g.id,?,?,LEAST(UTC_TIMESTAMP()+INTERVAL 1 HOUR,COALESCE(CAST(? AS DATETIME),'9999-12-31 23:59:59')),
         LEAST(COALESCE(CAST(? AS DATETIME),UTC_TIMESTAMP()+INTERVAL 30 DAY),UTC_TIMESTAMP()+INTERVAL 30 DAY)
         FROM oauth_model_grants g JOIN users u ON u.id=g.user_id AND u.is_active=1
         WHERE g.id=? AND g.user_id=? AND g.review_version=? AND COALESCE(CAST(? AS DATETIME),g.cleanup_after)>UTC_TIMESTAMP()",
        (access,refresh,deadline,deadline,grant.id,grant.user_id,client.version.as_str(),deadline)
    ).await.map_err(internal)?;
    if issued.rows_affected != 1 {
        return Err(invalid("invalid_grant"));
    }
    Ok(())
}

async fn rotate(
    mysql: &MysqlService,
    fields: &Form,
    client: &Client,
    access: &str,
    refresh: &str,
) -> Result<i64> {
    let previous = hex_sha256(field(fields, "refresh_token")?.as_bytes());
    let rotated = mysql.execute(
        "UPDATE oauth_model_sessions s JOIN oauth_model_grants g ON g.id=s.grant_id
         JOIN users u ON u.id=g.user_id AND u.is_active=1
         SET access_hash=?,refresh_hash=?,expires_at=LEAST(refresh_until,UTC_TIMESTAMP()+INTERVAL 1 HOUR)
         WHERE refresh_hash=? AND review_version=? AND refresh_until>UTC_TIMESTAMP()",
        (access,refresh,previous,client.version.as_str())
    ).await.map_err(internal)?;
    if rotated.rows_affected != 1 {
        return Err(invalid("invalid_grant"));
    }
    remaining(mysql, access).await
}
async fn remaining(mysql: &MysqlService, access: &str) -> Result<i64> {
    let (seconds,):(i64,) = mysql.fetch_optional(
        "SELECT TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(),expires_at) FROM oauth_model_sessions WHERE access_hash=?",
        (access,)
    ).await.map_err(internal)?.ok_or_else(|| invalid("invalid_grant"))?;
    Ok(seconds)
}

#[brz_http_server::get("/api/external/oauth/delegated/userinfo",access=public,api_log=false)]
async fn userinfo(
    #[inject(mysql)] mysql: &MysqlService,
    #[header("authorization")] auth: Option<&str>,
) -> Result<HttpResponse<Value>> {
    let token = crate::auth::bearer_credential(auth).ok_or_else(|| invalid("invalid_token"))?;
    let (id, name): (i32, String) = mysql
        .fetch_optional(
            format!(
                "SELECT users.id,users.user_name {REVIEW} {GRANT}
        WHERE a.status='approved' AND s.access_hash=? AND s.expires_at>UTC_TIMESTAMP()"
            ),
            (hex_sha256(token.as_bytes()),),
        )
        .await
        .map_err(internal)?
        .ok_or_else(|| invalid("invalid_token"))?;
    private(json!({"sub":id.to_string(),"id":id,"user_name":name}))
}

#[brz_http_server::post("/api/external/oauth/delegated/revoke",access=public,api_log=false)]
async fn revoke(
    #[inject(mysql)] mysql: &MysqlService,
    #[header("authorization")] auth: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<Value>> {
    let fields = form(content_type, auth, body)?;
    let client = authenticate(mysql, &fields).await?;
    let hash = hex_sha256(field(&fields, "token")?.as_bytes());
    let column = if field(&fields, "token")?.starts_with(ACCESS_PREFIX) {
        "access_hash"
    } else {
        "refresh_hash"
    };
    mysql
        .execute(
            format!(
                "DELETE s FROM oauth_model_sessions s
        JOIN oauth_model_grants g ON g.id=s.grant_id WHERE s.{column}=? AND g.review_version=?"
            ),
            (hash, client.version),
        )
        .await
        .map_err(internal)?;
    private(json!({}))
}

#[derive(FromMysqlRow)]
struct Candidate {
    id: i64,
    name: Option<String>,
    developer: Option<String>,
    expires: Option<String>,
}

#[brz_http_server::get("/api/oauth-model-grants")]
async fn grants(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    before: Option<i64>,
) -> Result<Value> {
    // Page the indexed grant IDs before applying live checks. Invalidated
    // reviews and signed-out sessions must not cause an unbounded scan.
    // Order by both index columns so MySQL can stop at the first matching
    // session instead of sorting every session for the grant.
    let mut rows: Vec<Candidate> = mysql.fetch_all(format!(
        "SELECT g.id,app.name,app.developer,DATE_FORMAT(IF(g.cleanup_after='9999-12-31 23:59:59',g.cleanup_after,s.refresh_until),'%Y-%m-%dT%H:%i:%sZ') expires
         FROM (SELECT id,review_version,cleanup_after FROM oauth_model_grants
               WHERE user_id=? AND id<? ORDER BY id DESC LIMIT 26) g
         LEFT JOIN LATERAL (SELECT k.name,owner.user_name developer {REVIEW}
              WHERE a.version=g.review_version AND a.status='approved') app ON TRUE
         LEFT JOIN LATERAL (
             SELECT latest.refresh_until FROM oauth_model_sessions latest
             WHERE latest.grant_id=g.id
             ORDER BY latest.grant_id DESC,latest.refresh_until DESC LIMIT 1
         ) s ON s.refresh_until>UTC_TIMESTAMP()
         ORDER BY g.id DESC"
    ),(user.0.id,before.unwrap_or(i64::MAX))).await.map_err(internal)?;
    let next = (rows.len() > 25).then(|| rows[24].id);
    rows.truncate(25);
    let items: Vec<_> = rows.into_iter().filter_map(|row| {
        let expires=row.expires?;Some(json!({"id":row.id,"name":row.name?,"developer":row.developer?,"expires":(!expires.starts_with("9999-")).then_some(expires)}))
    }).collect();
    Ok(json!({"items":items,"next":next}))
}

#[brz_http_server::delete("/api/oauth-model-grants/:id")]
async fn withdraw(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    id: i64,
) -> Result<Value> {
    mysql
        .execute(
            "DELETE FROM oauth_model_grants WHERE id=? AND user_id=?",
            (id, user.0.id),
        )
        .await
        .map_err(internal)?;
    Ok(json!({"ok":true}))
}
