// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn mcp_session_uses_the_renewed_grant_while_the_replica_lags() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (writer_admin, writer, writer_name) = connect(&address).await;
    let (replica_admin, replica, replica_name) = connect(&address).await;
    let url = |name: &str| format!("mysql://root@{address}/{name}?ssl-mode=disabled");
    let mysql = MysqlService::connect_read_write_with_options(
        &url(&writer_name),
        &url(&replica_name),
        Default::default(),
    )
    .await
    .unwrap();
    let result = tokio::spawn(assert_mcp_session_uses_renewed_grant(
        mysql.clone(),
        writer.clone(),
        replica.clone(),
    ))
    .await;
    mysql.close().await;
    disconnect(writer_admin, writer, &writer_name).await;
    disconnect(replica_admin, replica, &replica_name).await;
    result.unwrap();
}

async fn assert_mcp_session_uses_renewed_grant(
    mysql: MysqlService,
    writer: MysqlService,
    replica: MysqlService,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
    let mut app = oauth_app();
    app.id = 9001;
    for database in [&writer, &replica] {
        seed_connector_user(database).await;
        seed_current_grant(database).await;
        expire_refresh_fixture(database).await;
        bind_registration(database, &app, &endpoint).await;
    }

    let provider = async {
        let mut stream = read_refresh_request(&listener, "R0").await;
        drop(listener);
        respond_refresh(&mut stream, true, "A1", "R1").await;
    };
    let caller = user();
    let (session, ()) = tokio::join!(service::session_headers(&mysql, &app, &caller), provider);
    let (headers, _) = session.expect("MCP discovery must get the committed credential");
    assert!(headers.contains(&("Authorization".to_string(), "Bearer A1".to_string())));
    assert_eq!(
        read_spec(&replica).await["expiresAt"],
        "2020-01-01T00:00:00"
    );
    // A second discovery while the reader is still behind must reuse A1.
    let (headers, _) = service::session_headers(&mysql, &app, &caller)
        .await
        .expect("MCP discovery must reuse the writer's current credential");
    assert!(headers.contains(&("Authorization".to_string(), "Bearer A1".to_string())));
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn refresh_keeps_its_lease_when_the_client_changes_mid_exchange() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let worker = mysql.clone();
    let result = tokio::spawn(async move {
            worker.execute("DELETE FROM kinds", ()).await.unwrap();
            seed_current_grant(&worker).await;
            expire_refresh_fixture(&worker).await;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
            let mut app = oauth_app();
            app.id = 9001;
            bind_registration(&worker, &app, &endpoint).await;
            let config = refresh::OAuthConfig::from_env();
            let provider =
                async {
                    let mut stream = read_refresh_request(&listener, "R0").await;
                    worker.execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.oauthClientEpoch', 'replacement') WHERE id = 9001",
                (),
            ).await.unwrap();
                    respond_refresh(&mut stream, true, "A1", "R1").await;
                };
            let (outcome, ()) = tokio::join!(
                refresh::refresh_with(&worker, &app, USER_ID, &config),
                provider
            );
            assert!(matches!(outcome, Err(refresh::RefreshError::Unavailable)));
            let grant = db::find_connector_connection(&worker, SLUG, USER_ID).await.unwrap().unwrap();
            assert_eq!(ConnectorConnection::from_row(&grant).access_token().unwrap(), "A0");
            assert!(read_spec(&worker).await["oauthRefreshOwner"].is_string());
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

async fn expire_refresh_fixture(mysql: &MysqlService) {
    mysql.execute(
        "UPDATE kinds SET json = JSON_SET(json, '$.spec.expiresAt', '2020-01-01T00:00:00') WHERE kind = 'ConnectorConnection'",
        (),
    ).await.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn refresh_saves_a_rotation_without_serving_a_disabled_app() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let worker = mysql.clone();
    let result = tokio::spawn(async move {
        seed_current_grant(&worker).await;
        expire_refresh_fixture(&worker).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
        let mut app = oauth_app();
        app.id = 9001;
        bind_registration(&worker, &app, &endpoint).await;
        let config = refresh::OAuthConfig::from_env();
        let provider = async {
            let mut stream = read_refresh_request(&listener, "R0").await;
            set_enabled(&worker, false).await;
            respond_refresh(&mut stream, true, "A1", "R1").await;
        };

        let (outcome, ()) = tokio::join!(
            refresh::refresh_with(&worker, &app, USER_ID, &config),
            provider
        );
        assert!(matches!(outcome, Err(refresh::RefreshError::Unavailable)));
        let saved = read_spec(&worker).await;
        assert!(saved.get("oauthRefreshOwner").is_none());
        assert_eq!(saved["oauthRegistrationId"], json!(9002));
        assert!(matches!(
            refresh::refresh_with(&worker, &app, USER_ID, &config).await,
            Err(refresh::RefreshError::Unavailable)
        ));
        set_enabled(&worker, true).await;
        drop(listener);
        let resumed = refresh::refresh_with(&worker, &app, USER_ID, &config)
            .await
            .unwrap();
        assert_eq!(resumed.disposition, refresh::RefreshDisposition::Reused);
        assert_eq!(resumed.connection.access_token().unwrap(), "A1");
        assert_eq!(resumed.connection.refresh_token().as_deref(), Some("R1"));
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

async fn set_enabled(mysql: &MysqlService, enabled: bool) {
    let enabled_json = if enabled { "true" } else { "false" };
    mysql
        .execute(
            "UPDATE kinds SET json = JSON_SET(json, '$.spec.enabled', CAST(? AS JSON)) WHERE id = 9001",
            (enabled_json,),
        )
        .await
        .unwrap();
}

async fn read_refresh_request(
    listener: &tokio::net::TcpListener,
    expected_token: &str,
) -> tokio::net::TcpStream {
    let (mut stream, _) =
        tokio::time::timeout(std::time::Duration::from_secs(3), listener.accept())
            .await
            .unwrap()
            .unwrap();
    let mut bytes = Vec::new();
    let expected =
        format!("client_id=fixture&grant_type=refresh_token&refresh_token={expected_token}&");
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while !String::from_utf8_lossy(&bytes).contains(&expected) {
            assert!(stream.read_buf(&mut bytes).await.unwrap() > 0);
        }
    })
    .await
    .expect("refresh request must use the bound client and current token");
    stream
}

async fn respond_refresh(
    stream: &mut tokio::net::TcpStream,
    success: bool,
    access: &str,
    refresh: &str,
) {
    let (status, body) = if success {
        (
            "200 OK",
            json!({"access_token": access, "refresh_token": refresh, "expires_in": 3600}),
        )
    } else {
        ("400 Bad Request", json!({"error": "invalid_grant"}))
    };
    let response = format!(
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.to_string().len()
    );
    stream.write_all(response.as_bytes()).await.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn concurrent_refreshes_share_the_current_grant() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn(assert_concurrent_refreshes(mysql.clone())).await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn queued_refreshes_share_one_wait_for_a_remote_lease() {
    const QUEUED_USER_ID: i64 = USER_ID + 1;
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let worker = mysql.clone();
    let result = tokio::spawn(async move {
        seed_current_grant(&worker).await;
        expire_refresh_fixture(&worker).await;
        let mut app = oauth_app();
        app.id = 9001;
        bind_registration(&worker, &app, "http://127.0.0.1:1/token").await;
        worker
            .execute(
                "UPDATE kinds SET user_id = ?, json = JSON_SET(json, '$.spec.oauthRefreshOwner', 'remote',
                 '$.spec.oauthRefreshDeadline', UNIX_TIMESTAMP() + 90) WHERE kind = 'ConnectorConnection'",
                (QUEUED_USER_ID,),
            )
            .await
            .unwrap();
        let mut callers = tokio::task::JoinSet::new();
        for _ in 0..12 {
            let (worker, app) = (worker.clone(), app.clone());
            callers.spawn(async move {
                let config = refresh::OAuthConfig::from_env();
                refresh::refresh_with(&worker, &app, QUEUED_USER_ID, &config).await
            });
        }
        let outcomes = tokio::time::timeout(std::time::Duration::from_secs(4), callers.join_all())
            .await
            .expect("queued callers should share one bounded wait");
        for outcome in outcomes {
            assert!(matches!(
                outcome,
                Err(refresh::RefreshError::Provider(ref message))
                    if message == "connector refresh already in progress"
            ));
        }
        let row = db::find_connector_connection(&worker, SLUG, QUEUED_USER_ID)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.kinds_json.0.to_value()["spec"]["oauthRefreshOwner"], "remote");
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn registration_lookup_requires_typed_owner_and_exact_epoch() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let mut app = oauth_app();
    app.id = 9001;
    crate::sensitive_data::use_test_key();
    bind_registration(&mysql, &app, "http://127.0.0.1:1/token").await;
    mysql.execute(
        "UPDATE kinds SET json = JSON_SET(json, '$.spec.oauthClientEpoch', 'abc') WHERE id = 9001",
        (),
    ).await.unwrap();
    for (owner, epoch, valid) in [
        ("9001", "abc", true),
        ("\"9001\"", "abc", false),
        ("9001.0", "abc", false),
        ("9001", "ABC", false),
    ] {
        mysql.execute(
            "UPDATE kinds SET json = JSON_SET(json, '$.spec.appId', CAST(? AS JSON), '$.spec.epoch', ?) WHERE id = 9002",
            (owner, epoch),
        ).await.unwrap();
        assert_eq!(
            db::find_oauth_registration(&mysql, 9002, app.id, &app.slug)
                .await
                .unwrap()
                .is_some(),
            valid,
        );
    }
    disconnect(admin, mysql, &name).await;
}

async fn assert_concurrent_refreshes(mysql: MysqlService) {
    use refresh::RefreshDisposition::{Persisted, Reused, Superseded};
    use refresh::RefreshError::{Rejected, Unavailable};

    let success = r#"{"access_token":"A1","refresh_token":"R1","expires_in":3600}"#;
    let rejection = r#"{"error":"invalid_grant"}"#;
    for (status, body, rotated_elsewhere) in [
        ("200 OK", success, false),
        ("400 Bad Request", rejection, false),
        ("200 OK", success, true),
        ("400 Bad Request", rejection, true),
    ] {
        mysql.execute("DELETE FROM kinds", ()).await.unwrap();
        seed_current_grant(&mysql).await;
        mysql
            .execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.expiresAt', '2020-01-01T00:00:00')",
                (),
            )
            .await
            .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
        let mut app = oauth_app();
        app.id = 9001;
        bind_registration(&mysql, &app, &endpoint).await;
        assert_eq!(read_spec(&mysql).await["oauthRegistrationId"], 9002);
        assert!(
            db::find_oauth_registration(&mysql, 9002, app.id, &app.slug)
                .await
                .expect("lookup the bound client")
                .is_some(),
            "the original client must remain usable after changing the current registration"
        );
        // Serve one exchange. A database update during the exchange models a
        // different process changing the grant without taking the local lock.
        let provider_mysql = mysql.clone();
        let provider = async move {
            let Ok(Ok((mut stream, _))) =
                tokio::time::timeout(std::time::Duration::from_secs(2), listener.accept()).await
            else {
                return false;
            };
            drop(listener);
            let mut buffer = [0_u8; 4096];
            assert!(stream.read(&mut buffer).await.unwrap() > 0);
            if rotated_elsewhere {
                rotate_grant(&provider_mysql, "2035-01-01T00:00:00").await;
            }
            let response = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            true
        };
        let (first, second, contacted) =
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                tokio::join!(
                    refresh::refresh(&mysql, &app, USER_ID),
                    refresh::refresh(&mysql, &app, USER_ID),
                    provider
                )
            })
            .await
            .unwrap();
        assert!(
            contacted,
            "token endpoint was skipped: {first:?}, {second:?}"
        );
        if rotated_elsewhere {
            let first = first.unwrap();
            let second = second.unwrap();
            assert!(matches!(
                (&first.disposition, &second.disposition),
                (Superseded, Reused) | (Reused, Superseded)
            ));
            assert_eq!(first.connection.access_token_encrypted, "new-access");
            assert_eq!(second.connection.access_token_encrypted, "new-access");
            assert_eq!(
                read_spec(&mysql).await["refreshTokenEncrypted"],
                "new-refresh"
            );
        } else if status == "200 OK" {
            let first = first.unwrap();
            let second = second.unwrap();
            assert!(matches!(
                (&first.disposition, &second.disposition),
                (Persisted, Reused) | (Reused, Persisted)
            ));
            assert_eq!(first.connection.access_token().unwrap(), "A1");
            assert_eq!(second.connection.access_token().unwrap(), "A1");
            assert_eq!(read_spec(&mysql).await["oauthRegistrationId"], 9002);
            let (headers, _) = service::session_headers(&mysql, &app, &user())
                .await
                .unwrap();
            assert!(headers.contains(&("Authorization".into(), "Bearer A1".into())));
        } else {
            assert!(matches!(
                (first, second),
                (Err(Rejected), Err(Unavailable)) | (Err(Unavailable), Err(Rejected))
            ));
            assert_eq!(
                read_spec(&mysql).await["refreshTokenEncrypted"],
                Value::Null
            );
        }
    }
}

pub(super) async fn bind_registration(mysql: &MysqlService, app: &ConnectorApp, endpoint: &str) {
    let client = crate::sensitive_data::encrypt_sensitive_data(
        &json!({"token_endpoint": endpoint, "client_id": "fixture", "resource": app.mcp_url})
            .to_string(),
    )
    .unwrap();
    let app_spec = json!({"spec": {"authType": "oauth2", "enabled": true, "mcpUrl": app.mcp_url}});
    let registration = json!({"spec": {"appId": app.id, "epoch": "", "clientEncrypted": client}});
    mysql.execute(
        "INSERT INTO kinds (id, user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
         VALUES (9001, 0, 'ConnectorApp', ?, 'system', CAST(? AS JSON), 1, NOW(), NOW()), \
                (9002, 0, 'ConnectorOAuthRegistration', 'fixture', 'system', CAST(? AS JSON), 1, NOW(), NOW())",
        (app.slug.as_str(), crate::json_compat::python_json_value(&app_spec), crate::json_compat::python_json_value(&registration)),
    ).await.unwrap();
    mysql.execute(
        "UPDATE kinds SET json = JSON_SET(json, '$.spec.oauthRegistrationId', 9002) WHERE kind = 'ConnectorConnection'",
        (),
    ).await.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn an_abandoned_exchange_does_not_replay_the_rotating_grant() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            seed_current_grant(&mysql).await;
            let mut app = oauth_app();
            app.id = 9001;
            // Simulate the marker left by another process that lost the reply.
            mysql.execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.expiresAt', '2020-01-01T00:00:00', \
                    '$.spec.oauthRefreshOwner', 'other-process', '$.spec.oauthRefreshDeadline', 1) \
                 WHERE kind = 'ConnectorConnection'",
                (),
            ).await.unwrap();
            bind_registration(&mysql, &app, "http://127.0.0.1:1/token").await;
            assert!(matches!(
                refresh::refresh(&mysql, &app, USER_ID).await,
                Err(refresh::RefreshError::Rejected)
            ));
            assert_eq!(
                read_spec(&mysql).await["refreshTokenEncrypted"],
                Value::Null
            );
            assert_eq!(read_spec(&mysql).await["oauthRegistrationId"], 9002);
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}
