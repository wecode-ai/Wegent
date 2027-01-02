// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_http_server::{Query, Redirect};
use chrono::Utc;
use std::collections::BTreeMap;

const REQUEST: &str = "oauth_authorization_request:";
const CODE: &str = "oauth_authorization_code:";
const POP: &str =
    "local v=redis.call('GET',KEYS[1]); if v then redis.call('DEL',KEYS[1]) end; return v";

#[derive(Serialize, Deserialize)]
struct Request {
    client_kind_id: i64,
    client_id: String,
    redirect_uri: String,
    scope: String,
    state: String,
    code_challenge: String,
    created_at: i64,
}

#[derive(Serialize, Deserialize)]
struct Grant {
    #[serde(flatten)]
    request: Request,
    user_id: i32,
    issued_at: i64,
}

async fn read<T: serde::de::DeserializeOwned>(
    redis: Option<&RedisService>,
    key: String,
    consume: bool,
) -> Option<T> {
    let redis = redis?;
    let raw: Option<String> = if consume {
        redis.eval(POP, [key], [] as [&str; 0]).await.ok()?
    } else {
        // Preview immediately follows creation and must observe consumption too.
        let mut get = brz_redis::cmd("GET");
        get.arg(key);
        redis.command(get).await.ok()?
    };
    serde_json::from_str(&raw?).ok()
}

async fn store(
    redis: Option<&RedisService>,
    key: String,
    seconds: u64,
    value: &impl Serialize,
    message: &str,
) -> std::result::Result<(), Failure> {
    let failure = || Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "server_error", message);
    let data = serde_json::to_string(value).map_err(|_| failure())?;
    redis
        .ok_or_else(failure)?
        .set_ex(key.as_str(), seconds, data)
        .await
        .map_err(|_| failure())?;
    Ok(())
}

fn callback(uri: &str, fields: &[(&str, &str)], state: &str) -> String {
    let issuer = issuer_url();
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query
        .extend_pairs(fields.iter().copied())
        .append_pair("iss", issuer);
    if !state.is_empty() {
        query.append_pair("state", state);
    }
    // urllib.parse.quote_plus leaves "~" unescaped and quotes "*".
    let encoded = query.finish().replace("%7E", "~").replace('*', "%2A");
    let separator = if uri.contains('?') { '&' } else { '?' };
    format!("{uri}{separator}{encoded}")
}

type Fields = BTreeMap<String, String>;
fn validate(fields: &Fields) -> Result<()> {
    let mut errors = Vec::new();
    for (name, min, max, required) in [
        ("response_type", 0, 32, true),
        ("client_id", 1, 100, true),
        ("redirect_uri", 1, 2048, true),
        ("scope", 0, 100, false),
        ("state", 0, 2048, false),
        ("code_challenge", 43, 128, true),
        ("code_challenge_method", 0, 16, true),
    ] {
        let Some(input) = fields.get(name) else {
            if required {
                errors.push(json!({"type":"missing","loc":["query",name],"msg":"Field required","input":null}));
            }
            continue;
        };
        let n = input.chars().count();
        if n < min {
            let unit = if min == 1 { "character" } else { "characters" };
            errors.push(json!({"type":"string_too_short","loc":["query",name],"msg":format!("String should have at least {min} {unit}"),"input":input,"ctx":{"min_length":min}}));
        } else if n > max {
            errors.push(json!({"type":"string_too_long","loc":["query",name],"msg":format!("String should have at most {max} characters"),"input":input,"ctx":{"max_length":max}}));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(FastApiError::request_validation(errors))
    }
}

fn validate_grant(fields: &Fields, registered: bool) -> std::result::Result<(), Failure> {
    if fields["response_type"] != "code" {
        return Err(Failure::new(
            StatusCode::BAD_REQUEST,
            "unsupported_response_type",
            "Only response_type=code is supported",
        ));
    }
    if !registered {
        return Err(Failure::invalid("redirect_uri is not registered"));
    }
    if fields.get("scope").is_some_and(|s| s != SCOPE) {
        return Err(Failure::new(
            StatusCode::BAD_REQUEST,
            "invalid_scope",
            "Only userinfo.read is supported",
        ));
    }
    let challenge = &fields["code_challenge"];
    if fields["code_challenge_method"] != "S256"
        || challenge.len() != 43
        || !challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(Failure::invalid("PKCE S256 code_challenge is required"));
    }
    Ok(())
}

#[brz_http_server::get("/api/external/oauth/authorize",access=public,api_log=false)]
async fn authorize(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(frontend_url)] frontend_url: &str,
    query: Query<Vec<(String, String)>>,
) -> Result<Redirect> {
    let fields: Fields = query.0.into_iter().collect();
    validate(&fields)?;
    let entry = registration(mysql, &fields["client_id"]).await?;
    let uri = &fields["redirect_uri"];
    let registered = entry.client.redirect_uris.contains(uri);
    let state = fields.get("state").map(String::as_str).unwrap_or_default();
    let reject = |error: Failure| {
        if registered {
            Ok(Redirect::found(callback(
                uri,
                &[
                    ("error", error.code),
                    ("error_description", &error.description),
                ],
                state,
            )))
        } else {
            Err(error.response())
        }
    };
    if let Err(e) = entry
        .validated_issuer()
        .and_then(|_| validate_grant(&fields, registered))
    {
        return reject(e);
    }
    let id = random(32)?;
    let request = Request {
        client_kind_id: entry.id,
        client_id: entry.client.client_id,
        redirect_uri: uri.clone(),
        scope: SCOPE.into(),
        state: state.into(),
        code_challenge: fields["code_challenge"].clone(),
        created_at: Utc::now().timestamp(),
    };
    if let Err(e) = store(
        redis.as_ref(),
        format!("{REQUEST}{id}"),
        600,
        &request,
        "Unable to create authorization request",
    )
    .await
    {
        return reject(e);
    }
    Ok(Redirect::found(format!(
        "{}/auth/oauth/authorize?request_id={id}",
        frontend_url.trim_end_matches('/')
    )))
}

async fn current(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    id: &str,
    consume: bool,
) -> Result<(Request, String)> {
    let request: Request = read(redis, format!("{REQUEST}{id}"), consume)
        .await
        .ok_or_else(|| {
            let message = if consume {
                "Authorization request expired or already used"
            } else {
                "Authorization request expired or not found"
            };
            Failure::new(StatusCode::NOT_FOUND, "invalid_request", message).response()
        })?;
    let row: Option<(String, i64)> = mysql
        .fetch_optional(
            "SELECT name,IF(COALESCE(json->>'$.spec.enabled','true')='true',1,0)
        FROM kinds WHERE id=? AND kind='OAuthClient' AND namespace='system' AND is_active=1",
            (request.client_kind_id,),
        )
        .await
        .map_err(internal)?;
    let (name, enabled) = row.ok_or_else(|| {
        Failure::new(
            StatusCode::NOT_FOUND,
            "invalid_client",
            "OAuth client not found",
        )
        .response()
    })?;
    if enabled == 0 {
        return Err(invalid_client("OAuth client is disabled"));
    }
    Ok((request, name))
}

#[brz_http_server::get(
    "/api/external/oauth/authorization-requests/:request_id",
    api_log = false
)]
async fn preview(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[auth] _user: SessionUser,
    request_id: String,
) -> Result<Value> {
    let (request, name) = current(mysql, redis.as_ref(), &request_id, false).await?;
    Ok(
        json!({"request_id":request_id,"client_name":name,"client_id":request.client_id,"scope":request.scope,"redirect_uri":request.redirect_uri}),
    )
}

#[brz_http_server::post(
    "/api/external/oauth/authorization-requests/:request_id/approve",
    api_log = false
)]
async fn approve(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[auth] user: wegent_identity::auth::DirectAccountSession,
    request_id: String,
) -> Result<Value> {
    let (request, _) = current(mysql, redis.as_ref(), &request_id, true).await?;
    let code = format!("wgoac_{}", random(32)?);
    let url = callback(&request.redirect_uri, &[("code", &code)], &request.state);
    let grant = Grant {
        request,
        user_id: user.0.id,
        issued_at: Utc::now().timestamp(),
    };
    store(
        redis.as_ref(),
        format!("{CODE}{}", hex_sha256(code.as_bytes())),
        300,
        &grant,
        "Unable to issue code",
    )
    .await
    .map_err(Failure::response)?;
    Ok(json!({"redirect_url":url}))
}

pub(super) async fn redeem(
    redis: Option<&RedisService>,
    client: i64,
    code: &str,
    uri: &str,
    verifier: &str,
) -> Result<i32> {
    let grant: Grant = read(
        redis,
        format!("{CODE}{}", hex_sha256(code.as_bytes())),
        true,
    )
    .await
    .ok_or_else(|| token::invalid_grant("Invalid or expired code"))?;
    if grant.request.client_kind_id != client
        || grant.request.redirect_uri != uri
        || !crate::delegated_oauth::pkce(verifier, &grant.request.code_challenge)
    {
        return Err(token::invalid_grant("Authorization code is invalid"));
    }
    Ok(grant.user_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_validation_distinguishes_request_shape_from_oauth_errors() {
        let mut fields: Fields = [
            ("client_id", "wgo_test"),
            ("redirect_uri", "https://client.example/"),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
        ]
        .into_iter()
        .map(|(key, value)| (key.into(), value.into()))
        .collect();
        fields.insert("code_challenge".into(), "x".repeat(43));
        validate(&fields).unwrap();
        validate_grant(&fields, true).unwrap();
        fields.insert("code_challenge".into(), ".".repeat(43));
        validate(&fields).unwrap();
        assert_eq!(
            validate_grant(&fields, true).unwrap_err().code,
            "invalid_request"
        );
        fields.insert("code_challenge".into(), "x".repeat(42));
        assert_eq!(
            validate(&fields).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}
