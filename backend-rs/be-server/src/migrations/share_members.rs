// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Context, Result, ensure};
use brz_http::Method;

async fn check_anonymous_requests(base: &str) -> Result<()> {
    let client = crate::app_test_support::auth_http_client_builder().build()?;
    for (method, path, status) in [
        (Method::GET, "share/Team/1/members", 401),
        (Method::POST, "share/Team/1/members", 401),
        (Method::DELETE, "share/Team/1/members/2", 401),
        (Method::GET, "external/oauth/authorize", 422),
        (
            Method::GET,
            "external/oauth/authorization-requests/example",
            401,
        ),
        (
            Method::POST,
            "external/oauth/authorization-requests/example/approve",
            401,
        ),
        (Method::POST, "external/oauth/token", 422),
        (Method::GET, "external/oauth/userinfo", 401),
    ] {
        let response = client
            .request(method.clone(), format!("{base}/{path}"))?
            .send()
            .await?;
        let actual = response.status().as_u16();
        let body = response.json::<serde_json::Value>().await?;
        ensure!(
            actual == status,
            "{method:?} {path}: expected {status}, got {actual} {body}"
        );
        if path.ends_with("/userinfo") {
            assert_eq!(body["error"], "invalid_token");
        } else if status == 422 {
            assert_eq!(body["detail"], "Request parameter validation failed");
            assert!(body["errors"].is_array(), "{path}: {body}");
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL"]
async fn team_members_enforce_management_and_revoke_access() -> Result<()> {
    super::isolated(async |mysql| {
        crate::migrations::upgrade(mysql).await?;
        mysql.execute(
            "INSERT INTO users(id,user_name,password_hash,is_active,`role`,auth_source,preferences,git_info,created_at,updated_at)
             VALUES (1,'creator','',TRUE,'user','password','{}','{}',NOW(),NOW()),
                    (2,'reader','',TRUE,'user','password','{}','{}',NOW(),NOW())", (),
        ).await?;
        mysql.execute(
            "INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active,created_at,updated_at)
             VALUES(25,1,'Team','example','default','{}',1,NOW(),NOW()),
                   (26,1,'KnowledgeBase','library','default',JSON_OBJECT('spec',JSON_OBJECT('directAccessRequirement','read')),1,NOW(),NOW())", (),
        ).await?;
        mysql.execute(
            "INSERT INTO tasks(id,user_id,kind,name,namespace,json,is_active,created_at,updated_at,project_id,is_group_chat)
             VALUES(25,1,'Task','example','default','{}',1,NOW(),NOW(),0,1)", (),
        ).await?;
        let app = crate::app_test_support::app(mysql.clone());
        let routes = crate::startup::routes::build(&app).await?;
        let auth = crate::auth::AppAuthenticator::new(app.authentication_services());
        let server = crate::http_server::Server::bind_with_authenticator(
            "127.0.0.1:0".parse()?, routes, auth,
        ).await?;
        let base = format!("http://{}/api", server.local_addr()?);
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let serving = tokio::spawn(server.serve_until(async { let _ = stopped.await; }));
        let result: Result<()> = async {
            check_anonymous_requests(&base).await?;
            for resource in ["Team/25", "Task/25", "KnowledgeBase/26"] {
                check_members(&format!("{base}/share/{resource}/members"), &app)
                    .await.with_context(|| format!("membership for {resource}"))?;
            }
            Ok(())
        }.await;
        let _ = stop.send(());
        serving.await??;
        result
    }).await
}

async fn check_members(url: &str, app: &crate::state::AppState) -> Result<()> {
    use serde_json::{Value, json};
    let client = crate::app_test_support::auth_http_client_builder().build()?;
    let session =
        |name| wegent_identity::access_token::subject_access_token(&app.auth, name).unwrap();
    let owner = session("creator");
    let reader = session("reader");
    let add = || {
        client
            .post(url)
            .unwrap()
            .bearer_auth(&owner)
            .json(&json!({"user_id":2,"role":"Reporter"}))
    };
    let list = || client.get(url).unwrap().bearer_auth(&reader);
    ensure!(list().send().await?.status().as_u16() == 404);
    let created = add().send().await?.json::<Value>().await?;
    ensure!(
        created["user_id"] == 2 && created["role"] == "Reporter",
        "{created}"
    );
    let current = list().send().await?.json::<Value>().await?;
    ensure!(
        current["total"] == 1 && current["members"][0]["id"] == created["id"],
        "{current}"
    );
    ensure!(add().send().await?.status().as_u16() == 400);
    let delete = |actor: &str| {
        client
            .delete(format!("{url}/{}", created["id"]))
            .unwrap()
            .bearer_auth(actor)
    };
    ensure!(delete(&reader).send().await?.status().as_u16() == 403);
    ensure!(
        delete(&owner).send().await?.json::<Value>().await?
            == json!({"message":"Member removed successfully"})
    );
    ensure!(list().send().await?.status().as_u16() == 404);
    Ok(())
}
