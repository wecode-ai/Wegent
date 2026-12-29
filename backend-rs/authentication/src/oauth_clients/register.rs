// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Register clients only for approved owners, including login-only clients.
use super::*;
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::MysqlTransaction;
use rsa::pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding};
use serde_json::{Value, json};
use url::Url;
use wegent_backend_persistence::transaction_outcome::{Completion, run};
use wegent_identity::{flexible_auth::hex_sha256, random_token_urlsafe};

type Result<T> = std::result::Result<T, FastApiError>;

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum ClientType {
    #[default]
    Public,
    Confidential,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    name: String,
    #[serde(default)]
    client_type: ClientType,
    #[serde(default)]
    long_lived: bool,
    redirect_uris: Vec<String>,
    description: Option<String>,
}

fn validate(input: &mut Registration) -> Result<()> {
    let invalid = || {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid OAuth client registration",
        )
    };
    if input.name.trim().is_empty()
        || input.name.chars().count() > 100
        || input
            .description
            .as_ref()
            .is_some_and(|d| d.chars().count() > 500)
        || !(1..=20).contains(&input.redirect_uris.len())
    {
        return Err(invalid());
    }
    for uri in &mut input.redirect_uris {
        let url = Url::parse(uri).map_err(|_| invalid())?;
        if !matches!(url.scheme(), "http" | "https")
            || url.fragment().is_some()
            || url.as_str().len() > 2083
        {
            return Err(invalid());
        }
        *uri = url.into();
    }
    Ok(())
}

fn random(bytes: usize) -> Result<String> {
    let value = random_token_urlsafe(bytes);
    if value.is_empty() {
        return Err(unhandled());
    }
    Ok(value)
}

#[brz_http_server::post("/api/oauth-clients")]
async fn register(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    mut body: Registration,
) -> Result<HttpResponse<OAuthClientResponse>> {
    validate(&mut body)?;
    let response = match write_client(mysql, &user.0, &body, None).await? {
        Some(client) => client,
        None => {
            // Cold start only. Compute the key outside the writer transaction,
            // then recheck both the developer and issuer before inserting.
            static INIT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
            let _guard = INIT.lock().await;
            if let Some(client) = write_client(mysql, &user.0, &body, None).await? {
                client
            } else {
                let spec = tokio::task::spawn_blocking(signing_spec)
                    .await
                    .map_err(|_| unhandled())??;
                write_client(mysql, &user.0, &body, Some(spec))
                    .await?
                    .ok_or_else(unhandled)?
            }
        }
    };
    HttpResponse::new(response)
        .status(StatusCode::CREATED)
        .header("cache-control", "no-store")
        .map_err(|_| unhandled())
}

async fn write_client(
    mysql: &MysqlService,
    user: &UserRow,
    body: &Registration,
    signing: Option<Value>,
) -> Result<Option<OAuthClientResponse>> {
    run(
        mysql,
        async move |tx| {
            check_owner(tx, user.id, &body.name).await?;
            let Some(issuer) = ensure_issuer(tx, signing).await? else {
                return Ok(Completion::Rollback(None));
            };
            let client = insert_client(tx, user, body, issuer).await?;
            Ok(Completion::Commit(Some(client)))
        },
        unhandled,
    )
    .await
}

async fn check_owner(tx: &mut impl MysqlTransaction, owner: i32, name: &str) -> Result<()> {
    // Serialize name checks against concurrent registrations and revocation.
    let developer:Option<(i64,)> = tx.fetch_optional(
        "SELECT id FROM oauth_reviews WHERE owner_id=? AND client_kind_id=0 AND status='approved' FOR UPDATE",
        (owner,)).await.map_err(internal)?;
    if developer.is_none() {
        return Err(FastApiError::forbidden("Approved developer required"));
    }
    let duplicate:Option<(i32,)> = tx.fetch_optional(
        "SELECT id FROM kinds WHERE user_id=? AND kind='OAuthClient' AND namespace='system' AND name=? LIMIT 1",
        (owner,name)).await.map_err(internal)?;
    if duplicate.is_some() {
        return Err(FastApiError::json_body(
            StatusCode::BAD_REQUEST,
            json!({"detail":"OAuth client name exists","error_code":"invalid_request"}),
        ));
    }
    Ok(())
}

async fn insert_client(
    tx: &mut impl MysqlTransaction,
    user: &UserRow,
    body: &Registration,
    issuer: i64,
) -> Result<OAuthClientResponse> {
    let confidential = body.client_type == ClientType::Confidential;
    let secret = if confidential {
        Some(format!("wgos_{}", random(36)?))
    } else {
        None
    };
    let spec = json!({
        "clientId":format!("wgo_{}",random(24)?),
        "clientType":if confidential{"confidential"}else{"public"},
        "clientSecretHash":secret.as_ref().map(|s| hex_sha256(s.as_bytes())),
        "redirectUris":body.redirect_uris,
        "longLivedModelGrant":body.long_lived,
        "tokenIssuerRef":{"kindId":issuer},
        "accessTtlSeconds":3600,"refreshTtlSeconds":2592000,"enabled":true,
        "description":body.description.as_deref().unwrap_or_default()
    });
    let id = insert_kind(tx, user.id, OAUTH_CLIENT_KIND, &body.name, spec).await?;
    let row:ClientKindRow=tx.fetch_one(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE id=? AND user_id=? AND kind='OAuthClient' AND namespace='system'"),(id,user.id)).await.map_err(internal)?;
    let spec = parse_spec(&row)?;
    let mut client = build_response(row, spec, Some(user.user_name.clone()))?;
    client.client_secret = secret;
    Ok(client)
}

async fn insert_kind(
    tx: &mut impl MysqlTransaction,
    owner: i32,
    kind: &str,
    name: &str,
    spec: Value,
) -> Result<i64> {
    let doc = json!({"apiVersion":"agent.wecode.io/v1","kind":kind,"metadata":{"name":name,"namespace":"system"},"spec":spec,"status":{"state":"Available"}});
    Ok(tx
        .execute(
            "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at)
 VALUES(?,?,?,'system',?,1,NOW(),NOW())",
            (owner, kind, name, doc.to_string()),
        )
        .await
        .map_err(internal)?
        .last_insert_id as i64)
}

const MANAGED: &str = "Managed automatically for the external OAuth provider";

fn signing_spec() -> Result<Value> {
    let key = rsa::RsaPrivateKey::new(&mut rand_core::OsRng, 2048).map_err(|_| unhandled())?;
    let pem = key.to_pkcs8_pem(LineEnding::LF).map_err(|_| unhandled())?;
    let encrypted =
        wegent_identity::sensitive_data::encrypt_sensitive_data(&pem).map_err(|_| unhandled())?;
    let public = key
        .to_public_key()
        .to_public_key_pem(LineEnding::LF)
        .map_err(|_| unhandled())?;
    Ok(
        json!({"algorithm":"RS256","kid":random(18)?,"privateKeyEncrypted":encrypted,"publicKeyPem":public,"description":MANAGED}),
    )
}

async fn ensure_issuer(
    tx: &mut impl MysqlTransaction,
    signing: Option<Value>,
) -> Result<Option<i64>> {
    let issuer = format!(
        "{}/api",
        wegent_backend_config::public_base_url().trim_end_matches('/')
    );
    let existing:Option<(i32,i64)>=tx.fetch_optional("SELECT i.id,CAST(i.json->>'$.spec.maxTtlSeconds' AS SIGNED)
 FROM kinds i JOIN kinds k ON k.id=CAST(i.json->>'$.spec.signingKeyRef.kindId' AS UNSIGNED)
 AND k.user_id=0 AND k.kind='SigningKey' AND k.namespace='system' AND k.is_active=1
 WHERE i.user_id=0 AND i.kind='TokenIssuer' AND i.namespace='system' AND i.is_active=1
 AND i.json->'$.spec.enabled'=true AND BINARY i.json->>'$.spec.issuer'=? AND BINARY i.json->>'$.spec.audience'='wegent-userinfo'
 ORDER BY i.created_at,i.id LIMIT 1",(issuer.as_str(),)).await.map_err(internal)?;
    if let Some((id, max)) = existing {
        if max < 3600 {
            tx.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.maxTtlSeconds',3600) WHERE id=? AND user_id=0 AND kind='TokenIssuer' AND namespace='system' AND CAST(json->>'$.spec.maxTtlSeconds' AS SIGNED)<3600",(id,)).await.map_err(internal)?;
        }
        return Ok(Some(i64::from(id)));
    }
    let suffix = random(9)?;
    let Some(spec) = signing else { return Ok(None) };
    let key = insert_kind(
        tx,
        0,
        "SigningKey",
        &format!("oauth-provider-key-{suffix}"),
        spec,
    )
    .await?;
    insert_kind(tx,0,"TokenIssuer",&format!("oauth-provider-issuer-{suffix}"),json!({"signingKeyRef":{"kindId":key},"issuer":issuer,
 "audience":"wegent-userinfo","defaultTtlSeconds":3600,"maxTtlSeconds":3600,"enabled":true,"description":MANAGED})).await.map(Some)
}
