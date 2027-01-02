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
        (Method::POST, "external/oauth/revoke", 422),
        (Method::GET, "tasks/share/info", 422),
        (Method::POST, "groups", 401),
        (Method::POST, "groups/org/team/members", 401),
        (Method::DELETE, "groups/org/team", 401),
        (Method::POST, "runtime-work/workspaces/remove", 401),
        (Method::POST, "plugins/publication-requests/7/withdraw", 401),
        (
            Method::POST,
            "plugins/publication-requests/7/revisions",
            401,
        ),
        (
            Method::POST,
            "plugins/builtin/example/ensure-installed",
            401,
        ),
        (Method::POST, "smart-apps/submissions/7/cancel", 401),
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
            if path == "tasks/share/info" {
                assert_eq!(
                    body["errors"][0]["loc"],
                    serde_json::json!(["query", "share_token"])
                );
            }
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
             VALUES(25,1,'Team','example','default','{}',1,NOW(),NOW())", (),
        ).await?;
        mysql.execute(
            "INSERT INTO tasks(id,user_id,kind,name,namespace,json,is_active,created_at,updated_at,project_id,is_group_chat)
             VALUES(25,1,'Task','example','default','{}',1,NOW(),NOW(),0,1)", (),
        ).await?;
        let app = crate::app_test_support::app(mysql.clone());
        let routes = crate::startup::routes::build(&app).await?;
        for (method, suffix) in [("GET", ""), ("POST", ""), ("DELETE", "/2")] {
            for kind in ["Team", "team", "tEAm", "Task", "task", "TASK"] {
                assert!(routes.matches(method, &format!("/api/share/{kind}/25/members{suffix}")));
            }
            for kind in ["KnowledgeBase", "knowledgebase", "KNOWLEDGE_BASE"] {
                assert!(!routes.matches(method, &format!("/api/share/{kind}/25/members{suffix}")));
            }
        }
        let auth = crate::auth::AppAuthenticator::new(app.authentication_services());
        let server = crate::http_server::Server::bind_with_authenticator(
            "127.0.0.1:0".parse()?, routes, auth,
        ).await?;
        let base = format!("http://{}/api", server.local_addr()?);
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let serving = tokio::spawn(server.serve_until(async { let _ = stopped.await; }));
        let result: Result<()> = async {
            check_anonymous_requests(&base).await?;
            check_validation(&base, &app).await?;
            check_group_writes(&base, &app).await?;
            for resource in ["Team/25", "Task/25"] {
                check_members(&format!("{base}/share/{resource}/members"), &app)
                    .await.with_context(|| format!("membership for {resource}"))?;
            }
            mysql.execute(
                "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,requested_at,created_at,updated_at) VALUES
                 ('Namespace',31,'user','2','Reporter','approved',NOW(),NOW(),NOW()),
                 ('Namespace',32,'namespace','31','Reporter','approved',NOW(),NOW(),NOW()),
                 ('Namespace',31,'namespace','32','Reporter','approved',NOW(),NOW(),NOW()),
                 ('Team',25,'namespace','32invalid','Reporter','approved',NOW(),NOW(),NOW())", (),
            ).await?;
            let client = crate::app_test_support::auth_http_client_builder().build()?;
            let token = wegent_identity::access_token::subject_access_token(&app.auth, "reader").unwrap();
            let url = format!("{base}/share/Team/25/members");
            for (binding, expected) in [("32invalid", 404), ("32", 200), (" 0032", 200), ("+32", 200), ("32 ", 200)] {
                mysql.execute("UPDATE resource_members SET entity_id=? WHERE resource_type='Team' AND entity_type='namespace'", (binding,)).await?;
                let response = client.get(url.as_str())?.bearer_auth(&token).send().await?;
                assert_eq!(response.status().as_u16(), expected, "{binding}");
            }
            mysql.execute("UPDATE resource_members SET entity_id='+031' WHERE resource_type='Namespace' AND resource_id=32", ()).await?;
            ensure!(client.get(url.as_str())?.bearer_auth(&token).send().await?.status().as_u16() == 200);
            mysql.execute("DELETE FROM resource_members WHERE resource_type='Namespace' AND entity_type='user'", ()).await?;
            ensure!(client.get(url.as_str())?.bearer_auth(&token).send().await?.status().as_u16() == 404);
            Ok(())
        }.await;
        let _ = stop.send(());
        serving.await??;
        result
    }).await
}

async fn check_validation(base: &str, app: &crate::state::AppState) -> Result<()> {
    use serde_json::{Value, json};
    let client = crate::app_test_support::auth_http_client_builder().build()?;
    let owner = wegent_identity::access_token::subject_access_token(&app.auth, "creator").unwrap();
    let path = format!("{base}/share/Team/bad/members");
    for (request, expected) in [
        (
            client.delete(format!("{path}/bad"))?,
            json!([["path", "resource_id"], ["path", "member_id"]]),
        ),
        (
            client
                .post(path.as_str())?
                .json(&json!({"user_id":"bad","role":"Owner"})),
            json!([
                ["path", "resource_id"],
                ["body", "user_id"],
                ["body", "role"]
            ]),
        ),
        (
            client.post(path.as_str())?,
            json!([["path", "resource_id"], ["body"]]),
        ),
    ] {
        let response = request.bearer_auth(&owner).send().await?;
        ensure!(response.status().as_u16() == 422);
        let body = response.json::<Value>().await?;
        let errors = body["errors"]
            .as_array()
            .context("expected validation errors")?;
        let locations: Vec<_> = errors.iter().map(|error| &error["loc"]).collect();
        assert_eq!(json!(locations), expected, "{body}");
        if expected[1] == json!(["body"]) {
            assert_eq!(errors[1]["type"], "missing");
        }
    }
    Ok(())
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

async fn check_group_writes(base: &str, app: &crate::state::AppState) -> Result<()> {
    use serde_json::json;
    let client = crate::app_test_support::auth_http_client_builder().build()?;
    let token = wegent_identity::access_token::subject_access_token(&app.auth, "creator").unwrap();
    let groups = format!("{base}/groups");
    for name in ["org", "org/team", "org/team/dev"] {
        let response = client
            .post(groups.as_str())?
            .json(&json!({"name":name}))
            .bearer_auth(&token)
            .send()
            .await?;
        let status = response.status().as_u16();
        let body = response.json::<serde_json::Value>().await?;
        ensure!(
            status == 201 && body["name"] == name,
            "create {name}: {status} {body}"
        );
    }
    let path = format!("{groups}/org/team/dev/members");
    let response = client
        .post(path.as_str())?
        .json(&json!({"user_id":2,"role":"Reporter"}))
        .bearer_auth(&token)
        .send()
        .await?;
    let status = response.status().as_u16();
    let body = response.json::<serde_json::Value>().await?;
    ensure!(
        status == 201 && body["user_id"] == 2,
        "invite: {status} {body}"
    );
    for (name, expected) in [
        ("org", 400),
        ("org/team/dev", 204),
        ("org/team", 204),
        ("org", 204),
    ] {
        let response = client
            .delete(format!("{groups}/{name}"))?
            .bearer_auth(&token)
            .send()
            .await?;
        assert_eq!(response.status().as_u16(), expected, "delete {name}");
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL"]
async fn workspace_removal_rejects_legacy_device_grants_in_only_its_own_projects() -> Result<()> {
    super::isolated(verify_personal_device_grants).await
}

async fn verify_personal_device_grants(mysql: &brz_mysql::MysqlService) -> Result<()> {
    super::seed_collaboration(mysql).await?;
    mysql
        .execute(
            "UPDATE users SET git_info=JSON_OBJECT(),created_at=NOW(),updated_at=NOW() WHERE id=7",
            (),
        )
        .await?;
    mysql
        .execute(
            "INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES
              (31,8,'Device','personal','default','{}',1),
              (32,8,'Device','runner','default','{\"spec\":{\"workspaceOwnerId\":\"2001\"}}',1),
              (33,7,'Device','owner','default','{}',1),
              (34,8,'Device','shared','default','{}',1)",
            (),
        )
        .await?;
    mysql.execute(
            "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,role,status,requested_at,created_at,updated_at) VALUES
             ('Workspace',2001,'user','8','Developer','approved',NOW(),NOW(),NOW()),
             ('Device',31,'project','1001','Developer','approved',NOW(),NOW(),NOW()),
             ('Device',31,'project','1002','Developer','approved',NOW(),NOW(),NOW()),
             ('Device',32,'project','1001','Developer','approved',NOW(),NOW(),NOW()),
             ('Device',33,'project','1001','Developer','approved',NOW(),NOW(),NOW()),
             ('Device',34,'workspace','2001','Developer','approved',NOW(),NOW(),NOW()),
             ('Device',34,'workspace','2002','Developer','approved',NOW(),NOW(),NOW())", (),
        ).await?;
    let app = crate::app_test_support::app(mysql.clone());
    let routes = crate::startup::routes::build(&app).await?;
    let auth = crate::auth::AppAuthenticator::new(app.authentication_services());
    let server =
        crate::http_server::Server::bind_with_authenticator("127.0.0.1:0".parse()?, routes, auth)
            .await?;
    let base = format!("http://{}/api/v1", server.local_addr()?);
    let url = format!("{base}/workspaces/2001/members/8");
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serving = tokio::spawn(server.serve_until(async {
        let _ = stopped.await;
    }));
    let token = wegent_identity::access_token::subject_access_token(&app.auth, "qa-owner").unwrap();
    let client = crate::app_test_support::auth_http_client_builder().build()?;
    let response = client.delete(url)?.bearer_auth(&token).send().await?;
    assert_eq!(response.status().as_u16(), 204);
    drop(response);
    let grants: Vec<(i64,String,String)> = mysql.fetch_all(
            "SELECT resource_id,entity_id,status FROM resource_members WHERE resource_type='Device' ORDER BY resource_id,entity_id", ()
        ).await?;
    assert_eq!(
        grants,
        vec![
            (31, "1001".into(), "rejected".into()),
            (31, "1002".into(), "approved".into()),
            (32, "1001".into(), "approved".into()),
            (33, "1001".into(), "approved".into()),
            (34, "2001".into(), "rejected".into()),
            (34, "2002".into(), "approved".into()),
        ]
    );
    let grant = format!("{base}/cloud-projects/1001/execution-environments");
    let authorize = async || -> Result<u16> {
        Ok(client
            .post(&grant)?
            .bearer_auth(&token)
            .json(&serde_json::json!({"device_id":31}))
            .send()
            .await?
            .status()
            .as_u16())
    };
    assert_eq!(authorize().await?, 403);
    mysql.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,role,status,requested_at,created_at,updated_at)
            VALUES('Device',31,'workspace','2001','Developer','approved',NOW(),NOW(),NOW())", ()).await?;
    assert_eq!(authorize().await?, 201);
    assert_eq!(authorize().await?, 409);
    drop(client);
    let _ = stop.send(());
    serving.await??;
    Ok(())
}
