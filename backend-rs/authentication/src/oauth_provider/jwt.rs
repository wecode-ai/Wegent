// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation};
use rsa::{
    RsaPublicKey,
    pkcs1::{DecodeRsaPublicKey, EncodeRsaPublicKey},
    pkcs8::{DecodePublicKey, PrivateKeyInfo, SecretDocument},
};
use wegent_identity::sensitive_data::decrypt_sensitive_data;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigningKey {
    kid: String,
    algorithm: String,
    private_key_encrypted: String,
}

// jsonwebtoken without the PEM feature expects raw PKCS#1 DER.
fn encoding_key(pem: &str) -> Option<EncodingKey> {
    let (label, document) = SecretDocument::from_pem(pem).ok()?;
    let bytes = match label {
        "RSA PRIVATE KEY" => document.as_bytes(),
        "PRIVATE KEY" => {
            PrivateKeyInfo::try_from(document.as_bytes())
                .ok()?
                .private_key
        }
        _ => return None,
    };
    Some(EncodingKey::from_rsa_der(bytes))
}

// Acquire before opening a writer transaction so saturation doesn't queue
// signing work behind a held refresh-token lock or an idle connection.
pub(super) async fn signing_slot() -> Result<tokio::sync::SemaphorePermit<'static>> {
    static SLOTS: std::sync::LazyLock<tokio::sync::Semaphore> = std::sync::LazyLock::new(|| {
        tokio::sync::Semaphore::new(std::thread::available_parallelism().map_or(1, usize::from))
    });
    SLOTS.acquire().await.map_err(internal)
}

pub(super) async fn sign(
    entry: &Registration,
    issuer: &Issuer,
    user: i32,
    key: String,
) -> Result<String> {
    let now = Utc::now().timestamp();
    let claims = json!({"iss":issuer.issuer,"sub":format!("user:{user}"),"aud":issuer.audience,
        "iat":now,"exp":now+entry.client.access_ttl_seconds,"jti":uuid4_hex()?,
        "issuer_id":entry.client.token_issuer_ref.kind_id,"token_use":"external_userinfo",
        "scope":SCOPE,"client_id":entry.client.client_id,"client_kind_id":entry.id,"user_id":user});
    tokio::task::spawn_blocking(move || encode(&key, &claims))
        .await
        .map_err(internal)?
}

pub(super) fn issuer_unavailable() -> FastApiError {
    Failure::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "temporarily_unavailable",
        "Token issuer is unavailable",
    )
    .response()
}

fn encode(key: &str, claims: &Value) -> Result<String> {
    let key: SigningKey = serde_json::from_str(key).map_err(internal)?;
    if key.algorithm != "RS256" || key.kid.is_empty() {
        return Err(FastApiError::unhandled());
    }
    let pem = decrypt_sensitive_data(&key.private_key_encrypted).map_err(internal)?;
    if pem.is_empty() {
        return Err(issuer_unavailable());
    }
    let encoding = encoding_key(&pem).ok_or_else(FastApiError::unhandled)?;
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some(key.kid);
    header.typ = Some("at+jwt".into());
    jsonwebtoken::encode(&header, claims, &encoding).map_err(internal)
}

#[derive(Deserialize)]
struct Lookup {
    issuer_id: i64,
}

#[derive(FromMysqlRow)]
struct Verifier {
    issuer: String,
    kid: String,
    public_key: String,
}

#[derive(Deserialize)]
struct Claims {
    iat: i64,
    exp: i64,
    #[serde(rename = "jti")]
    _jti: String,
    token_use: String,
    scope: String,
    sub: String,
    user_id: i32,
    client_id: String,
    client_kind_id: i64,
}

fn invalid_token() -> FastApiError {
    Failure::new(
        StatusCode::UNAUTHORIZED,
        "invalid_token",
        "Invalid external access token",
    )
    .response()
}

fn lookup(token: &str) -> Option<(Lookup, String)> {
    let header = jsonwebtoken::decode_header(token).ok()?;
    if header.alg != Algorithm::RS256
        || !matches!(header.typ.as_deref(), Some("at+jwt" | "application/at+jwt"))
    {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(token.split('.').nth(1)?).ok()?;
    Some((serde_json::from_slice(&bytes).ok()?, header.kid?))
}

fn verify(token: &str, verifier: &Verifier) -> Option<Claims> {
    let key = RsaPublicKey::from_public_key_pem(&verifier.public_key)
        .or_else(|_| RsaPublicKey::from_pkcs1_pem(&verifier.public_key))
        .ok()?;
    let der = key.to_pkcs1_der().ok()?;
    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_audience(&[AUDIENCE]);
    validation.set_issuer(&[&verifier.issuer]);
    validation.set_required_spec_claims(&["iss", "sub", "aud", "exp"]);
    validation.validate_nbf = true;
    validation.leeway = 0;
    let claims = jsonwebtoken::decode::<Claims>(
        token,
        &DecodingKey::from_rsa_der(der.as_bytes()),
        &validation,
    )
    .ok()?
    .claims;
    let now = Utc::now().timestamp();
    (claims.iat <= now
        && claims.exp > now
        && claims.token_use == "external_userinfo"
        && claims.scope == SCOPE
        && claims.sub == format!("user:{}", claims.user_id))
    .then_some(claims)
}

#[brz_http_server::get("/api/external/oauth/userinfo",access=public,api_log=false)]
async fn userinfo(
    #[inject(mysql)] mysql: &MysqlService,
    #[header("authorization")] auth: Option<&str>,
) -> Result<Value> {
    let (_, token) = auth
        .and_then(|a| a.split_once(' '))
        .filter(|(s, t)| s.eq_ignore_ascii_case("bearer") && !t.is_empty())
        .ok_or_else(|| {
            Failure::new(
                StatusCode::UNAUTHORIZED,
                "invalid_token",
                "External Bearer access token is required",
            )
            .response()
        })?;
    let (reference, kid) = lookup(token).ok_or_else(invalid_token)?;
    let verifier: Option<Verifier> = mysql.fetch_optional(
        "SELECT CAST(i.json->>'$.spec.issuer' AS CHAR) AS issuer,CAST(k.json->>'$.spec.kid' AS CHAR) AS kid,CAST(k.json->>'$.spec.publicKeyPem' AS CHAR) AS public_key
         FROM kinds i JOIN kinds k ON k.id=CAST(i.json->>'$.spec.signingKeyRef.kindId' AS UNSIGNED)
         AND k.user_id=0 AND k.kind='SigningKey' AND k.namespace='system' AND k.is_active=1 AND k.json->>'$.spec.algorithm'='RS256'
         WHERE i.id=? AND i.user_id=0 AND i.kind='TokenIssuer' AND i.namespace='system' AND i.is_active=1",
        (reference.issuer_id,),
    ).await.map_err(internal)?;
    let verifier = verifier
        .filter(|v| v.kid == kid)
        .ok_or_else(invalid_token)?;
    let token = token.to_owned();
    let claims = tokio::task::spawn_blocking(move || verify(&token, &verifier))
        .await
        .map_err(internal)?
        .ok_or_else(invalid_token)?;
    let user: Option<(String, Option<String>, String)> = mysql.fetch_optional(
        "SELECT u.user_name,u.email,CAST(c.json->>'$.spec.clientId' AS CHAR) FROM users u JOIN kinds c ON c.id=?
         AND c.kind='OAuthClient' AND c.namespace='system' AND c.is_active=1
         AND COALESCE(c.json->>'$.spec.enabled','true')='true' WHERE u.id=? AND u.is_active=1",
        (claims.client_kind_id, claims.user_id),
    ).await.map_err(internal)?;
    let (name, email, _) = user
        .filter(|(_, _, id)| *id == claims.client_id)
        .ok_or_else(invalid_token)?;
    Ok(json!({"id":claims.user_id,"user_name":name,"email":email}))
}
