// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use url::Url;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL and Redis"]
async fn external_oauth_identity_and_rotation() -> Result<()> {
    wegent_identity::sensitive_data::use_test_key();
    super::isolated(async |mysql|{
        super::upgrade(mysql).await?;
        mysql.execute("INSERT INTO users(id,user_name,password_hash,is_active,`role`,auth_source,preferences,git_info,created_at,updated_at)
                VALUES (1,'developer','',TRUE,'user','password','{}','{}',NOW(),NOW()),
                       (2,'visitor','',TRUE,'user','password','{}','{}',NOW(),NOW())",()).await?;
        mysql.execute("INSERT INTO oauth_reviews(owner_id,client_id,version,status) VALUES(1,'dev:1','grant','approved')",()).await?;
        let mut app=crate::app_test_support::app(mysql.clone());
        let endpoint:std::net::SocketAddr=std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
        ensure!(endpoint.ip().is_loopback());
        Arc::get_mut(&mut app).unwrap().redis=Some(brz_redis::RedisService::single(endpoint.to_string()).await?);
        let routes=crate::startup::routes::build(&app).await?;
        let auth=crate::auth::AppAuthenticator::new(app.authentication_services());
        let server=crate::http_server::Server::bind_with_authenticator("127.0.0.1:0".parse()?,routes,auth).await?;
        let base=format!("http://{}/api",server.local_addr()?);
        let (stop,stopped)=tokio::sync::oneshot::channel();
        let serving=tokio::spawn(server.serve_until(async{let _=stopped.await;}));
        let result=exercise(&base,&app).await;
        let _=stop.send(());
        serving.await??;
        result
    }).await
}

const CALLBACK: &str = "https://client.example/callback?existing=ok";

fn param(url: &str, key: &str) -> Result<String> {
    Url::parse(url)?
        .query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
        .context("missing redirect parameter")
}

#[track_caller]
fn ok(response: brz_http::Response) -> impl std::future::Future<Output = Result<Value>> {
    let caller = std::panic::Location::caller();
    async move {
        let status = response.status();
        let body = response.json::<Value>().await?;
        ensure!(
            status.is_success(),
            "{caller}: {status}, error={}",
            body["error"]
        );
        Ok(body)
    }
}

async fn exercise(base: &str, app: &crate::state::AppState) -> Result<()> {
    let http = crate::app_test_support::auth_http_client_builder()
        .configure(|b| b.redirect(brz_http::reqwest::redirect::Policy::none()))
        .build()?;
    let session =
        |name| wegent_identity::access_token::subject_access_token(&app.auth, name).unwrap();
    let user = session("visitor");
    let client = ok(http
        .post(format!("{base}/oauth-clients"))?
        .bearer_auth(session("developer"))
        .json(&json!({"name":"login","client_type":"confidential","redirect_uris":[CALLBACK]}))
        .send()
        .await?)
    .await?;
    let id = client["client_id"].as_str().unwrap();
    let secret = client["client_secret"].as_str().unwrap();
    let oauth = format!("{base}/external/oauth");
    revoke(&http, &oauth, &app.mysql, &client).await?;
    let verifier = wegent_identity::random_token_urlsafe(32);
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(verifier.as_bytes()));
    let authorize = |uri: &str, scope: &str| {
        http.get(format!("{oauth}/authorize")).unwrap().query(&[
            ("client_id", id),
            ("redirect_uri", uri),
            ("state", "test +ä"),
            ("response_type", "code"),
            ("scope", scope),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
        ])
    };
    let invalid = authorize("https://unknown.example/", "userinfo.read")
        .send()
        .await?;
    ensure!(invalid.status().as_u16() == 400 && !invalid.headers().contains_key("location"));
    let denied = authorize(CALLBACK, "models.invoke").send().await?;
    ensure!(denied.status().as_u16() == 302);
    ensure!(param(denied.headers()["location"].to_str()?, "error")? == "invalid_scope");
    let start = authorize(CALLBACK, "userinfo.read").send().await?;
    ensure!(start.status().as_u16() == 302);
    let request = param(start.headers()["location"].to_str()?, "request_id")?;
    let preview = format!("{oauth}/authorization-requests/{request}");
    ensure!(http.get(&preview)?.send().await?.status().as_u16() == 401);
    let info = ok(http.get(&preview)?.bearer_auth(&user).send().await?).await?;
    ensure!(
        info == json!({"request_id":request,"client_name":"login","client_id":id,"scope":"userinfo.read","redirect_uri":CALLBACK})
    );
    let approve = || {
        http.post(format!("{preview}/approve"))
            .unwrap()
            .bearer_auth(&user)
    };
    let decision = ok(approve().send().await?).await?;
    ensure!(approve().send().await?.status().as_u16() == 404);
    let callback = decision["redirect_url"].as_str().unwrap();
    ensure!(param(callback, "state")? == "test +ä" && param(callback, "existing")? == "ok");
    ensure!(param(callback, "iss")?.ends_with("/api"));
    let code = param(callback, "code")?;
    exchange(&http, &oauth, id, secret, &code, &verifier).await
}

async fn revoke(
    http: &brz_http::Client,
    oauth: &str,
    mysql: &brz_mysql::MysqlService,
    client: &Value,
) -> Result<()> {
    let kind = client["id"].as_i64().unwrap();
    let id = client["client_id"].as_str().unwrap();
    let secret = client["client_secret"].as_str().unwrap();
    mysql
        .execute(
            "INSERT INTO oauth_refresh_tokens(token_hash,family_id,client_kind_id,used_at)
         VALUES (SHA2('old',256),'rotated',?,UTC_TIMESTAMP()),
                (SHA2('new',256),'rotated',?,DEFAULT),
                (SHA2('foreign',256),'other',0,DEFAULT)",
            (kind, kind),
        )
        .await?;
    let request = |token: &str, hint: &str, password: &str| {
        http.post(format!("{oauth}/revoke"))
            .unwrap()
            .header(
                "authorization",
                format!("Basic {}", STANDARD.encode(format!("{id}:{password}"))),
            )
            .form(&[("token", token), ("token_type_hint", hint)])
    };
    let unsupported = request("old", "access_token", secret).send().await?;
    ensure!(unsupported.status().as_u16() == 400);
    ensure!(unsupported.json::<Value>().await?["error"] == "unsupported_token_type");
    ensure!(request("old", "", "wrong").send().await?.status().as_u16() == 401);
    for token in ["unknown", "foreign", "old", "old"] {
        let response = request(token, "refresh_token", secret).send().await?;
        ensure!(response.status().as_u16() == 200 && response.bytes().await?.is_empty());
        let (revoked,): (i64,) = mysql
            .fetch_one(
                "SELECT COUNT(*) FROM oauth_refresh_tokens WHERE revoked_at<>'1970-01-01 00:00:00'",
                (),
            )
            .await?;
        ensure!(revoked == if token == "old" { 2 } else { 0 });
    }
    Ok(())
}

async fn exchange(
    http: &brz_http::Client,
    oauth: &str,
    id: &str,
    secret: &str,
    code: &str,
    verifier: &str,
) -> Result<()> {
    let basic = |password: &str| format!("Basic {}", STANDARD.encode(format!("{id}:{password}")));
    let token = |password: &str| {
        http.post(format!("{oauth}/token"))
            .unwrap()
            .header("authorization", basic(password))
            .form(&[
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", CALLBACK),
                ("code_verifier", verifier),
            ])
    };
    let wrong = token("wrong").send().await?;
    ensure!(
        wrong.status().as_u16() == 401
            && wrong.headers()["www-authenticate"]
                == "Basic realm=\"oauth\", error=\"invalid_client\""
    );
    let response = token(secret).send().await?;
    ensure!(
        response
            .headers()
            .get("cache-control")
            .is_some_and(|v| v == "no-store")
    );
    let pair = ok(response).await?;
    ensure!(
        pair["token_type"] == "Bearer"
            && pair["scope"] == "userinfo.read"
            && pair["expires_in"] == 3600
    );
    ensure!(token(secret).send().await?.status().as_u16() == 400);
    let identity = |access: &str| {
        http.get(format!("{oauth}/userinfo"))
            .unwrap()
            .bearer_auth(access)
    };
    let access = pair["access_token"].as_str().unwrap();
    let info = ok(identity(access).send().await?).await?;
    ensure!(info == json!({"id":2,"user_name":"visitor","email":null}));
    ensure!(
        identity(&format!("{access}X"))
            .send()
            .await?
            .status()
            .as_u16()
            == 401
    );
    let rotate = |pair: &Value| {
        http.post(format!("{oauth}/token")).unwrap().form(&[
            ("grant_type", "refresh_token"),
            ("client_id", id),
            ("client_secret", secret),
            ("refresh_token", pair["refresh_token"].as_str().unwrap()),
        ])
    };
    let replacement = ok(rotate(&pair).send().await?).await?;
    for (tokens, message) in [
        (&pair, "Refresh token replay detected"),
        (&replacement, "Refresh token is inactive"),
    ] {
        let rejected = rotate(tokens).send().await?;
        ensure!(rejected.status().as_u16() == 400);
        ensure!(
            rejected.json::<Value>().await?
                == json!({"error":"invalid_grant","error_description":message})
        );
    }
    Ok(())
}
