// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::sync::Arc;
use url::Url;

async fn check_precreated_sessions(mysql: &brz_mysql::MysqlService) -> Result<()> {
    let graph = super::graph::Graph::load()?;
    let sessions = graph.get("c6286d1c45ab")?;
    mysql
        .with_transaction(async |tx| {
            wegent_database_migrations::test_support::execute_revision(tx, sessions, false).await
        })
        .await?;
    // Token rotation must never move the absolute refresh deadline.
    mysql
        .execute(
            "ALTER TABLE oauth_model_sessions MODIFY refresh_until DATETIME NOT NULL
         DEFAULT '1970-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP",
            (),
        )
        .await?;
    let error = super::upgrade(mysql).await.unwrap_err();
    ensure!(error.to_string().contains("oauth_model_sessions"));
    let count: i64 = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()",
            (),
        )
        .await?;
    ensure!(count == 1);
    mysql
        .execute(
            "ALTER TABLE oauth_model_sessions MODIFY refresh_until DATETIME NOT NULL
         DEFAULT '1970-01-01 00:00:00'",
            (),
        )
        .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL and Redis"]
async fn delegated_oauth_permissions() -> Result<()> {
    wegent_identity::sensitive_data::use_test_key();
    super::isolated(async |mysql|{
        check_precreated_sessions(mysql).await?;
        super::upgrade(mysql).await?;
        // Simulate manual provisioning before the versioned upgrade.
        mysql.execute("UPDATE alembic_version SET version_num='a48dce2fe173'",()).await?;
        mysql.execute("ALTER TABLE oauth_reviews ALTER reviewer_id DROP DEFAULT",()).await?;
        ensure!(super::upgrade(mysql).await.is_err());
        mysql.execute("ALTER TABLE oauth_reviews ALTER reviewer_id SET DEFAULT 0",()).await?;
        mysql.execute("ALTER TABLE oauth_reviews CONVERT TO CHARACTER SET latin1",()).await?;
        ensure!(super::upgrade(mysql).await.is_err());
        mysql.execute("ALTER TABLE oauth_reviews CONVERT TO CHARACTER SET utf8mb4",()).await?;
        // Even an invisible unique index participates in duplicate-key updates.
        mysql.execute("CREATE UNIQUE INDEX uniq_review_only ON oauth_model_grants(review_version) INVISIBLE",()).await?;
        ensure!(super::upgrade(mysql).await.is_err());
        mysql.execute("DROP INDEX uniq_review_only ON oauth_model_grants",()).await?;
        mysql.execute("CREATE INDEX idx_review_only ON oauth_model_grants(review_version)",()).await?;
        // A longer unique key would allow duplicate grants for the same user and review.
        mysql.execute("ALTER TABLE oauth_model_grants DROP INDEX uniq_user_review,
            ADD UNIQUE KEY uniq_user_review(user_id,review_version,id DESC)",()).await?;
        ensure!(super::upgrade(mysql).await.is_err());
        mysql.execute("ALTER TABLE oauth_model_grants DROP INDEX uniq_user_review,
            ADD UNIQUE KEY uniq_user_review(user_id,review_version)",()).await?;
        super::upgrade(mysql).await?;
        super::downgrade(mysql,"a48dce2fe173").await?;
        super::upgrade(mysql).await?;
        for (id,role) in [(1,"admin"),(2,"user"),(3,"user")] {
            mysql.execute("INSERT INTO users(id,user_name,password_hash,is_active,`role`,auth_source,preferences,git_info,created_at,updated_at)
                VALUES (?,?,'',TRUE,?,'password','{}','{}',NOW(),NOW())",(id,format!("account{id}"),role)).await?;
        }
        mysql.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active,created_at,updated_at)
          VALUES(77,2,'OAuthClient','draft','system',?,1,NOW(),NOW())",
          (json!({"spec":{"clientId":"wgo_demo","enabled":true,"clientType":"public","redirectUris":[CALLBACK]}}).to_string(),)).await?;
        let mut app=crate::app_test_support::app(mysql.clone());
        let endpoint:std::net::SocketAddr=std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
        ensure!(endpoint.ip().is_loopback());
        Arc::get_mut(&mut app).unwrap().redis=Some(brz_redis::RedisService::single(endpoint.to_string()).await?);
        let routes=crate::startup::routes::build(app.clone()).await?;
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

const CALLBACK: &str = "https://app.example/callback";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

#[track_caller]
fn ok(response: brz_http::Response) -> impl std::future::Future<Output = Result<Value>> {
    let location = std::panic::Location::caller();
    async move {
        let status = response.status();
        let body = response.json::<Value>().await?;
        ensure!(
            status.is_success(),
            "{location}: expected success, got {status}"
        );
        Ok(body)
    }
}

fn param(url: &str, name: &str) -> Result<String> {
    Url::parse(url)?
        .query_pairs()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
        .context("missing redirect parameter")
}

async fn exercise(base: &str, app: &crate::state::AppState) -> Result<()> {
    let http = crate::app_test_support::auth_http_client_builder()
        .configure(|b| b.redirect(brz_http::reqwest::redirect::Policy::none()))
        .build()?;
    let session =
        |name| wegent_identity::access_token::subject_access_token(&app.auth, name).unwrap();
    let (admin, dev, user) = (
        session("account1"),
        session("account2"),
        session("account3"),
    );
    let forms = format!("{base}/oauth-reviews");
    let reviews = format!("{base}/admin/oauth-reviews");
    let apply = |id| {
        http.post(&forms)
            .unwrap()
            .bearer_auth(&dev)
            .json(&json!({"client_kind_id":id,"purpose":"drafting"}))
    };
    ensure!(apply(77).send().await?.status().as_u16() == 403);
    let register = |name: &str, kind: &str, uri: &str| {
        http.post(format!("{base}/oauth-clients"))
            .unwrap()
            .bearer_auth(&dev)
            .json(&json!({"name":name,"client_type":kind,"redirect_uris":[uri]}))
    };
    ensure!(
        register("denied", "public", CALLBACK)
            .send()
            .await?
            .status()
            .as_u16()
            == 403
    );
    let mut developer = String::new();
    for id in [0, 77] {
        ok(apply(id).send().await?).await?;
        let items = ok(http.get(&reviews)?.bearer_auth(&admin).send().await?).await?;
        let version = items
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["client_kind_id"] == id)
            .context("missing application")?["version"]
            .as_str()
            .unwrap();
        if id == 0 {
            developer = version.to_string()
        }
        let endpoint = format!("{reviews}/{version}");
        let body = json!({"approved":true});
        ensure!(
            http.post(&endpoint)?
                .bearer_auth(&dev)
                .json(&body)
                .send()
                .await?
                .status()
                .as_u16()
                == 403
        );
        ok(http
            .post(&endpoint)?
            .bearer_auth(&admin)
            .json(&body)
            .send()
            .await?)
        .await?;
    }
    // A second developer's application must not reset the first developer's approval.
    ok(http
        .post(&forms)?
        .bearer_auth(&user)
        .json(&json!({"client_kind_id":0,"purpose":"independent"}))
        .send()
        .await?)
    .await?;
    let confidential = register("server", "confidential", CALLBACK)
        .send()
        .await
        .context("first registration and signing key initialization")?;
    ensure!(confidential.status().as_u16() == 201);
    let created = ok(confidential).await?;
    ensure!(
        created["client_secret"]
            .as_str()
            .is_some_and(|v| v.starts_with("wgos_"))
    );
    ensure!(
        ok(register("public", "public", CALLBACK).send().await?).await?["client_secret"].is_null()
    );
    ensure!(
        register("public", "public", CALLBACK)
            .send()
            .await?
            .status()
            .as_u16()
            == 400
    );
    ensure!(
        register("invalid", "public", "https://app.example/#fragment")
            .send()
            .await?
            .status()
            .as_u16()
            == 422
    );
    let catalog = ok(http
        .get(format!("{base}/oauth-clients/catalog"))?
        .bearer_auth(&dev)
        .send()
        .await?)
    .await?;
    ensure!(
        catalog["items"].as_array().unwrap().len() == 3
            && catalog["items"][0].get("redirect_uris").is_none()
    );
    let details = format!("{base}/oauth-clients/{}", created["id"]);
    ensure!(
        ok(http.get(&details)?.bearer_auth(&dev).send().await?).await?["client_secret"].is_null()
    );
    ensure!(
        http.get(&details)?
            .bearer_auth(&user)
            .send()
            .await?
            .status()
            .as_u16()
            == 404
    );
    let scoped = ok(http
        .get(format!("{forms}?client_kind_id=0"))?
        .bearer_auth(&dev)
        .send()
        .await?)
    .await?;
    ensure!(scoped.as_array().unwrap().len() == 1 && scoped[0]["client_kind_id"] == 0);
    let oauth = format!("{base}/external/oauth/delegated");
    let authorize = |uri: &str| {
        http.get(format!("{oauth}/authorize")).unwrap().query(&[
            ("client_id", "wgo_demo"),
            ("redirect_uri", uri),
            ("state", "roundtrip"),
            ("response_type", "code"),
            ("scope", "userinfo.read models.invoke"),
            ("code_challenge_method", "S256"),
            ("code_challenge", CHALLENGE),
        ])
    };
    ensure!(
        authorize("https://wrong.example/")
            .send()
            .await?
            .status()
            .as_u16()
            == 400
    );
    let consent = async |account: &str| -> Result<String> {
        let start = authorize(CALLBACK).send().await?;
        ensure!(
            start.status().as_u16() == 302,
            "authorize {} {:?}",
            start.status(),
            start.headers()
        );
        let id = param(start.headers()["location"].to_str()?, "request_id")?;
        let preview = format!("{oauth}/requests/{id}");
        let info = ok(http.get(&preview)?.bearer_auth(account).send().await?).await?;
        ensure!(info["developer"] == "account2" && info["purpose"] == "drafting");
        let approve = || {
            http.post(format!("{preview}/approve"))
                .unwrap()
                .bearer_auth(account)
        };
        let decision = ok(approve().send().await?).await?;
        ensure!(approve().send().await?.status().as_u16() == 400);
        let callback = decision["redirect_url"].as_str().unwrap();
        ensure!(param(callback, "state")? == "roundtrip");
        param(callback, "code")
    };
    let exchange = |code: &str| {
        http.post(format!("{oauth}/token")).unwrap().form(&[
            ("client_id", "wgo_demo"),
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", CALLBACK),
        ])
    };
    let login = async || -> Result<Value> {
        let code = consent(&user).await?;
        let tokens = ok(exchange(&code).send().await?).await?;
        ensure!(exchange(&code).send().await?.status().as_u16() == 400);
        Ok(tokens)
    };
    let tokens = login().await?;
    let identity = |token: &Value| {
        http.get(format!("{oauth}/userinfo"))
            .unwrap()
            .bearer_auth(token.as_str().unwrap())
    };
    let access = &tokens["access_token"];
    ensure!(ok(identity(access).send().await?).await?["id"] == 3);
    ensure!(
        http.get(&forms)?
            .bearer_auth(access.as_str().unwrap())
            .send()
            .await?
            .status()
            .as_u16()
            == 401
    );
    // An unexpected unique key added after provisioning must not cross account boundaries.
    app.mysql
        .execute(
            "CREATE UNIQUE INDEX uniq_review_only ON oauth_model_grants(review_version)",
            (),
        )
        .await?;
    let conflict = consent(&dev).await?;
    let rejected = exchange(&conflict).send().await?;
    ensure!(rejected.status().as_u16() == 400);
    ensure!(rejected.json::<Value>().await?["error"] == "invalid_grant");
    app.mysql
        .execute("DROP INDEX uniq_review_only ON oauth_model_grants", ())
        .await?;
    let independent = consent(&dev).await?;
    let other = ok(exchange(&independent).send().await?).await?;
    ensure!(ok(identity(&other["access_token"]).send().await?).await?["id"] == 2);
    ensure!(ok(identity(access).send().await?).await?["id"] == 3);
    let proxy = |token: &Value| {
        http.post(format!(
            "{base}/runtime-work/llm-responses-proxy/chat/completions"
        ))
        .unwrap()
        .bearer_auth(token.as_str().unwrap())
        .json(&json!({"model":"unconfigured"}))
    };
    ensure!(proxy(access).send().await?.status().as_u16() == 404);
    verify_inference(&http, app, base, access.as_str().unwrap()).await?;
    let refresh = |tokens: &Value| {
        http.post(format!("{oauth}/token")).unwrap().form(&[
            ("client_id", "wgo_demo"),
            ("grant_type", "refresh_token"),
            ("refresh_token", tokens["refresh_token"].as_str().unwrap()),
        ])
    };
    let rotated = ok(refresh(&tokens).send().await?).await?;
    ensure!(refresh(&tokens).send().await?.status().as_u16() == 400);
    ensure!(identity(access).send().await?.status().as_u16() == 401);
    let list = async || -> Result<Value> {
        ok(http
            .get(format!("{base}/oauth-model-grants"))?
            .bearer_auth(&user)
            .send()
            .await?)
        .await
    };
    let first = list().await?["items"].take();
    let second = login().await?;
    let grants = list().await?["items"].take();
    ensure!(grants.as_array().unwrap().len() == 1 && grants[0]["name"] == "draft");
    ensure!(first[0]["id"] == grants[0]["id"]);
    let records = format!("{base}/oauth-model-grants/{}/usage", grants[0]["id"]);
    let history = ok(http.get(&records)?.bearer_auth(&user).send().await?).await?;
    ensure!(history[0]["tokens"] == 17);
    ensure!(ok(http.get(&records)?.bearer_auth(&dev).send().await?).await? == json!([]));
    let stats = format!("{base}/oauth-clients/77/usage");
    ensure!(
        ok(http.get(&stats)?.bearer_auth(&dev).send().await?).await?
            == json!({"calls":1,"tokens":17,"reported":1})
    );
    ensure!(ok(http.get(&stats)?.bearer_auth(&user).send().await?).await?["calls"] == 0);
    let grant = grants[0]["id"].as_i64().context("grant id")?;
    app.mysql
        .execute(
            "INSERT INTO oauth_model_usage(client_kind_id,grant_id,tokens,completed_at)
         VALUES (77,?,-1,NOW()),(77,?,0,NOW())",
            (grant, grant),
        )
        .await?;
    let recent = ok(http.get(&records)?.bearer_auth(&user).send().await?).await?;
    ensure!(recent[0]["tokens"] == 0 && recent[1].get("tokens") == Some(&Value::Null));
    ensure!(
        ok(http.get(&stats)?.bearer_auth(&dev).send().await?).await?
            == json!({"calls":3,"tokens":17,"reported":2})
    );
    let withdraw = format!("{base}/oauth-model-grants/{}", grants[0]["id"]);
    ok(http.delete(&withdraw)?.bearer_auth(&dev).send().await?).await?;
    for session in [&rotated, &second] {
        ensure!(ok(identity(&session["access_token"]).send().await?).await?["id"] == 3);
    }
    let outstanding = consent(&user).await?;
    ok(http.delete(&withdraw)?.bearer_auth(&user).send().await?).await?;
    ensure!(list().await? == json!({"items":[],"next":null}));
    let current = login().await?;
    let renewed = list().await?;
    ensure!(renewed["items"][0]["id"] != grants[0]["id"]);
    // A whole page of stale reviews must not hide the next valid grant.
    app.mysql
        .execute(
            "INSERT INTO oauth_model_grants(user_id,review_version,cleanup_after)
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25)
         SELECT 3,CONCAT('stale-',i),NOW()+INTERVAL 1 DAY FROM n",
            (),
        )
        .await?;
    let stale = list().await?;
    ensure!(stale["items"] == json!([]));
    let cursor = stale["next"].as_i64().context("missing continuation")?;
    let continued = ok(http
        .get(format!("{base}/oauth-model-grants?before={cursor}"))?
        .bearer_auth(&user)
        .send()
        .await?)
    .await?;
    ensure!(continued == renewed);
    ensure!(exchange(&outstanding).send().await?.status().as_u16() == 400);
    for session in [&rotated, &second] {
        ensure!(
            identity(&session["access_token"])
                .send()
                .await?
                .status()
                .as_u16()
                == 401
        );
        ensure!(
            proxy(&session["access_token"])
                .send()
                .await?
                .status()
                .as_u16()
                == 401
        );
        ensure!(refresh(session).send().await?.status().as_u16() == 400);
    }
    ensure!(ok(identity(&current["access_token"]).send().await?).await?["id"] == 3);
    ok(http
        .post(format!("{reviews}/{developer}"))?
        .bearer_auth(&admin)
        .json(&json!({"approved":false}))
        .send()
        .await?)
    .await?;
    ensure!(
        proxy(&current["access_token"])
            .send()
            .await?
            .status()
            .as_u16()
            == 401
    );
    Ok(())
}

async fn verify_inference(
    http: &brz_http::Client,
    app: &crate::state::AppState,
    base: &str,
    access: &str,
) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let provider = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/v1", provider.local_addr()?);
    for (owner, key) in [(0, "shared"), (2, "developer"), (3, "authorized-user")] {
        let model = json!({"spec":{"protocol":"openai-chat-completions","modelConfig":{"env":{
            "model_id":"provider-model","api_key":key,"base_url":url
        }}}});
        app.mysql.execute(
            "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at)
            VALUES(?,'Model','draft','default',?,1,NOW(),NOW())",(owner,model.to_string())
        ).await?;
    }
    let call = || {
        http.post(format!(
            "{base}/runtime-work/llm-responses-proxy/chat/completions"
        ))
        .unwrap()
        .bearer_auth(access)
        .json(&json!({"model":"draft","messages":[{"role":"user","content":"draft"}]}))
    };
    ensure!(call().send().await?.status().as_u16() == 503);
    let serve = async {
        let (stream, _) = provider.accept().await?;
        let mut reader = BufReader::new(stream);
        let mut headers = String::new();
        loop {
            let n = reader.read_line(&mut headers).await?;
            ensure!(n > 0);
            if n == 2 {
                break;
            }
        }
        let headers = headers.to_lowercase();
        ensure!(headers.contains("authorization: bearer authorized-user\r\n"));
        ensure!(!headers.contains("x-billing-owner"));
        let length: usize = headers
            .lines()
            .find_map(|h| h.strip_prefix("content-length:"))
            .context("missing length")?
            .trim()
            .parse()?;
        let mut body = vec![0; length];
        reader.read_exact(&mut body).await?;
        ensure!(serde_json::from_slice::<Value>(&body)?["model"] == "provider-model");
        let body = json!({"usage":{"total_tokens":17}}).to_string();
        reader.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await?;
        Ok::<_, anyhow::Error>(())
    };
    let invoke = async {
        let response = call()
            .header("x-wegent-model-type", "user")
            .header("x-wegent-model-user-id", "2")
            .header("x-wegent-upstream-header-x-billing-owner", "developer")
            .send()
            .await?;
        ok(response).await?;
        Ok::<_, anyhow::Error>(())
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        tokio::try_join!(serve, invoke)
    })
    .await
    .context("waiting for delegated model call")??;
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let count: (i64,) = app
                .mysql
                .fetch_one(
                    "SELECT COUNT(*) FROM oauth_model_usage WHERE client_kind_id=77",
                    (),
                )
                .await?;
            if count.0 > 0 {
                return Ok::<_, anyhow::Error>(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .context("waiting for usage persistence")??;
    Ok(())
}
