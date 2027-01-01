// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use brz_http_server::Response;
use brz_mysql::MysqlTransaction;
use std::collections::BTreeMap;
use wegent_backend_persistence::transaction_outcome::{Completion, run};
use wegent_identity::internal_auth::constant_time_eq;

type Form = BTreeMap<String, String>;

pub(super) fn invalid_grant(message: &str) -> FastApiError {
    Failure::new(StatusCode::BAD_REQUEST, "invalid_grant", message).response()
}

async fn form(content_type: &str, body: &[u8], required: &str) -> Result<Form> {
    let mime = content_type.split(';').next().unwrap_or_default().trim();
    let mut form: Form = if mime.eq_ignore_ascii_case("application/x-www-form-urlencoded") {
        url::form_urlencoded::parse(body)
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect()
    } else if mime.eq_ignore_ascii_case("multipart/form-data") {
        let malformed = || {
            FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "There was an error parsing the body",
            )
        };
        let data: brz_http_server::Multipart =
            brz_http_server::__private::multipart(body, Some(content_type.as_bytes()))
                .await
                .map_err(|_| malformed())?;
        data.form().map_err(|_| malformed())?
    } else {
        Form::new()
    };
    form.retain(|_, v| !v.is_empty());
    if !form.contains_key(required) {
        return Err(FastApiError::request_validation(
            json!([{"type":"missing","loc":["body",required],"msg":"Field required","input":null}]),
        ));
    }
    Ok(form)
}

fn unquote_plus(value: &str) -> String {
    // Decode a single component, even if it contains literal '&' or '='.
    let escaped = format!("x={}", value.replace('&', "%26"));
    url::form_urlencoded::parse(escaped.as_bytes())
        .next()
        .unwrap()
        .1
        .into_owned()
}

fn credentials(auth: &str, fields: &mut Form) -> Result<(String, Option<String>)> {
    let id = fields.remove("client_id").unwrap_or_default();
    let secret = fields.remove("client_secret");
    if auth.is_empty() {
        return Ok((id, secret));
    }
    let (scheme, encoded) = auth.split_once(' ').unwrap_or((auth, ""));
    if !scheme.eq_ignore_ascii_case("basic") {
        return Err(invalid_client("Unsupported client authentication method"));
    }
    if !id.is_empty() || secret.is_some() {
        return Err(
            Failure::invalid("Multiple client authentication methods are not allowed").response(),
        );
    }
    let malformed = || invalid_client("Malformed HTTP Basic client credentials");
    let bytes = STANDARD.decode(encoded).map_err(|_| malformed())?;
    let decoded = std::str::from_utf8(&bytes).map_err(|_| malformed())?;
    let (id, secret) = decoded.split_once(':').ok_or_else(malformed)?;
    Ok((unquote_plus(id), Some(unquote_plus(secret))))
}

enum Grant<'a> {
    Code(&'a str, &'a str, &'a str),
    Refresh(&'a str),
}

fn grant(fields: &Form) -> Result<Grant<'_>> {
    let field = |name: &str| fields.get(name).map(String::as_str);
    match field("grant_type") {
        Some("authorization_code") => {
            match (field("code"), field("redirect_uri"), field("code_verifier")) {
                (Some(code), Some(uri), Some(verifier)) => Ok(Grant::Code(code, uri, verifier)),
                _ => Err(
                    Failure::invalid("code, redirect_uri, and code_verifier are required")
                        .response(),
                ),
            }
        }
        Some("refresh_token") => field("refresh_token")
            .map(Grant::Refresh)
            .ok_or_else(|| Failure::invalid("refresh_token is required").response()),
        _ => Err(Failure::new(
            StatusCode::BAD_REQUEST,
            "unsupported_grant_type",
            "Unsupported OAuth grant type",
        )
        .response()),
    }
}

fn authenticate<'a>(entry: &'a Registration, secret: Option<&str>) -> Result<&'a Issuer> {
    let issuer = entry.validated_issuer().map_err(Failure::response)?;
    if matches!(entry.client.client_type, ClientType::Confidential) {
        let actual = hex_sha256(secret.unwrap_or_default().as_bytes());
        let expected = entry
            .client
            .client_secret_hash
            .as_deref()
            .unwrap_or_default();
        if !constant_time_eq(expected.as_bytes(), actual.as_bytes()) {
            return Err(invalid_client("Client authentication failed"));
        }
    }
    Ok(issuer)
}

#[brz_http_server::post("/api/external/oauth/revoke",access=public,api_log=false)]
async fn revoke(
    #[inject(mysql)] mysql: &MysqlService,
    #[header("authorization")] auth: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    body: &[u8],
) -> Result<Response> {
    let mut fields = form(content_type.unwrap_or_default(), body, "token").await?;
    let (id, secret) = credentials(auth.unwrap_or_default(), &mut fields)?;
    if fields.get("token_type_hint").map(String::as_str) == Some("access_token") {
        return Err(Failure::new(
            StatusCode::BAD_REQUEST,
            "unsupported_token_type",
            "Access token revocation is not supported",
        )
        .response());
    }
    let entry = registration(mysql, &id).await?;
    authenticate(&entry, secret.as_deref())?;
    // A rotated token still identifies its family. Unknown or foreign tokens match no rows.
    mysql
        .execute(
            "UPDATE oauth_refresh_tokens AS target
         JOIN oauth_refresh_tokens AS presented ON presented.family_id=target.family_id
         SET target.revoked_at=UTC_TIMESTAMP()
         WHERE presented.token_hash=? AND presented.client_kind_id=?
         AND target.revoked_at='1970-01-01 00:00:00'",
            (hex_sha256(fields["token"].as_bytes()), entry.id),
        )
        .await
        .map_err(internal)?;
    Ok(Response::empty(StatusCode::OK))
}

#[brz_http_server::post("/api/external/oauth/token",access=public,api_log=false)]
async fn token(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[header("authorization")] auth: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<Value>> {
    let mut fields = form(content_type.unwrap_or_default(), body, "grant_type").await?;
    let (id, secret) = credentials(auth.unwrap_or_default(), &mut fields)?;
    let grant = grant(&fields)?;
    let entry = registration(mysql, &id).await?;
    let issuer = authenticate(&entry, secret.as_deref())?;
    let pair = match grant {
        Grant::Code(code, uri, verifier) => {
            let user = authorization::redeem(redis.as_ref(), entry.id, code, uri, verifier).await?;
            let _slot = jwt::signing_slot().await?;
            run(
                mysql,
                async |tx| {
                    let (pair, _) = issue(tx, &entry, issuer, user, &uuid4_hex()?).await?;
                    Ok(Completion::Commit(pair))
                },
                FastApiError::unhandled,
            )
            .await?
        }
        Grant::Refresh(token) => rotate(mysql, &entry, issuer, token).await?,
    };
    HttpResponse::new(pair)
        .header("cache-control", "no-store")
        .map_err(internal)?
        .header("pragma", "no-cache")
        .map_err(internal)
}

#[derive(FromMysqlRow)]
struct Refresh {
    id: i64,
    user_id: i32,
    family_id: String,
    used: i64,
    inactive: i64,
}

async fn rotate(
    mysql: &MysqlService,
    entry: &Registration,
    issuer: &Issuer,
    token: &str,
) -> Result<Value> {
    let hash = hex_sha256(token.as_bytes());
    let _slot = jwt::signing_slot().await?;
    run(
        mysql,
        async |tx| {
            let row: Option<Refresh> = tx.fetch_optional(
                "SELECT id,user_id,family_id,used_at<>'1970-01-01 00:00:00' AS used,
                 (revoked_at<>'1970-01-01 00:00:00' OR expires_at<=UTC_TIMESTAMP()) AS inactive
                 FROM oauth_refresh_tokens WHERE token_hash=? AND client_kind_id=? FOR UPDATE",
                (hash, entry.id),
            ).await.map_err(internal)?;
            let row = row.ok_or_else(|| invalid_grant("Invalid refresh token"))?;
            if row.used != 0 {
                tx.execute(
                    "UPDATE oauth_refresh_tokens SET revoked_at=UTC_TIMESTAMP()
                     WHERE family_id=? AND revoked_at='1970-01-01 00:00:00'",
                    (row.family_id,),
                ).await.map_err(internal)?;
                tracing::warn!(
                    client_kind_id=entry.id, user_id=row.user_id, "OAuth refresh token replay detected"
                );
                // Commit family revocation even though the request itself fails.
                return Ok(Completion::Commit(Err(invalid_grant("Refresh token replay detected"))));
            }
            if row.inactive != 0 {
                return Err(invalid_grant("Refresh token is inactive"));
            }
            let (pair, next) = issue(tx, entry, issuer, row.user_id, &row.family_id).await?;
            tx.execute(
                "UPDATE oauth_refresh_tokens SET used_at=UTC_TIMESTAMP(),replaced_by_id=? WHERE id=?",
                (next, row.id),
            ).await.map_err(internal)?;
            Ok(Completion::Commit(Ok(pair)))
        },
        FastApiError::unhandled,
    ).await?
}

async fn issue(
    tx: &mut impl MysqlTransaction,
    entry: &Registration,
    issuer: &Issuer,
    user: i32,
    family: &str,
) -> Result<(Value, u64)> {
    let row: Option<(Option<String>,)> = tx.fetch_optional(
        "SELECT CAST(k.json->'$.spec' AS CHAR) FROM users u
         LEFT JOIN kinds k ON k.id=? AND k.user_id=0 AND k.namespace='system' AND k.kind='SigningKey' AND k.is_active=1
         WHERE u.id=? AND u.is_active=1",
        (issuer.signing_key_ref.kind_id, user),
    ).await.map_err(internal)?;
    let (key,) = row.ok_or_else(|| invalid_grant("User is inactive"))?;
    let Some(key) = key.filter(|_| issuer.enabled) else {
        return Err(jwt::issuer_unavailable());
    };
    let access = jwt::sign(entry, issuer, user, key).await?;
    let refresh = format!("wgrt_{}", random(48)?);
    let next = tx.execute(
        "INSERT INTO oauth_refresh_tokens(token_hash,token_prefix,family_id,client_kind_id,user_id,expires_at)
         VALUES(?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL ? SECOND))",
        (
            hex_sha256(refresh.as_bytes()), &refresh[..16], family, entry.id, user,
            entry.client.refresh_ttl_seconds,
        ),
    ).await.map_err(internal)?.last_insert_id;
    Ok((
        json!({"access_token":access,"token_type":"Bearer","expires_in":entry.client.access_ttl_seconds,
        "refresh_token":refresh,"scope":SCOPE}),
        next,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn basic_is_form_decoded_and_excludes_post_credentials() {
        let auth = format!("bAsIc {}", STANDARD.encode("a%3Ab:s%2B+x&y="));
        let mut fields = form(
            "application/x-www-form-urlencoded; charset=utf-8",
            b"grant_type=refresh_token&client_id=example",
            "grant_type",
        )
        .await
        .unwrap();
        assert!(credentials(&auth, &mut fields).is_err());
        assert_eq!(
            credentials(&auth, &mut Form::new()).unwrap(),
            ("a:b".into(), Some("s+ x&y=".into()))
        );
        assert!(credentials("Basic !!!", &mut Form::new()).is_err());
    }
}
