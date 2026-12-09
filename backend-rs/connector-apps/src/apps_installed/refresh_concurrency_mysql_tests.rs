// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

const LEGACY_CALLBACK: &str = "https://production.example.test/oauth/callback";

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn refresh_keeps_its_lease_when_the_client_changes_mid_exchange() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let worker = mysql.clone();
    let result = tokio::spawn(async move {
        for replace_legacy in [false, true] {
            worker.execute("DELETE FROM kinds", ()).await.unwrap();
            seed_current_grant(&worker).await;
            expire_refresh_fixture(&worker).await;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
            let mut app = oauth_app();
            app.id = 9001;
            bind_registration(&worker, &app, &endpoint).await;
            let mut config = refresh::OAuthConfig::from_env();
            let field = if replace_legacy {
                config.legacy_redirect_uri = LEGACY_CALLBACK.into();
                config.legacy_slugs.insert(app.slug.clone());
                "$.spec.oauthClientEncrypted"
            } else {
                "$.spec.oauthClientEpoch"
            };
            let provider =
                async {
                    let mut stream = read_refresh_request(&listener, "R0").await;
                    worker.execute(
                "UPDATE kinds SET json = JSON_SET(json, ?, 'replacement') WHERE id = 9001",
                (field,),
            ).await.unwrap();
                    respond_refresh(&mut stream, true, "A1", "R1").await;
                };
            let (outcome, ()) = tokio::join!(
                refresh::refresh_with(&worker, &app, USER_ID, &config),
                provider
            );
            let outcome = outcome.unwrap();
            assert_eq!(outcome.disposition, refresh::RefreshDisposition::Superseded);
            assert_eq!(outcome.connection.access_token().unwrap(), "A0");
            assert!(read_spec(&worker).await["oauthRefreshOwner"].is_string());
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn legacy_and_new_refresh_preserve_the_winning_grant() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn(assert_mixed_refreshes(mysql.clone())).await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

async fn assert_mixed_refreshes(mysql: MysqlService) {
    let mut app = oauth_app();
    app.id = 9001;
    let mut config = refresh::OAuthConfig::from_env();
    config.legacy_redirect_uri = LEGACY_CALLBACK.into();
    config.legacy_slugs.insert(app.slug.clone());
    for new_wins in [false, true] {
        for legacy_writes_first in [false, true] {
            mysql.execute("DELETE FROM kinds", ()).await.unwrap();
            seed_current_grant(&mysql).await;
            expire_refresh_fixture(&mysql).await;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
            bind_registration(&mysql, &app, &endpoint).await;
            let row = db::find_connector_connection(&mysql, &app.slug, USER_ID)
                .await
                .unwrap()
                .unwrap();
            let original = super::super::connection::ConnectorConnection::from_row(&row);
            let legacy_write = || {
                legacy_refresh_write(
                    &mysql,
                    row.kinds_id,
                    !new_wins,
                    original.refresh_token_encrypted.as_deref().unwrap(),
                    &original.access_token_encrypted,
                )
            };
            let provider = async {
                let mut stream = read_refresh_request(&listener, "R0").await;
                if legacy_writes_first {
                    assert_eq!(legacy_write().await, 1);
                }
                respond_refresh(&mut stream, new_wins, "new-access", "new-refresh").await;
            };
            let (result, ()) = tokio::join!(
                refresh::refresh_with(&mysql, &app, USER_ID, &config),
                provider
            );
            if !legacy_writes_first {
                assert_eq!(legacy_write().await, u64::from(!new_wins));
            }
            if new_wins {
                assert_eq!(
                    result.unwrap().connection.access_token().unwrap(),
                    "new-access"
                );
                assert_eq!(read_spec(&mysql).await["oauthRegistrationId"], 9002);
            } else {
                if legacy_writes_first {
                    assert_eq!(
                        result.unwrap().connection.access_token().unwrap(),
                        "legacy-access"
                    );
                } else {
                    assert!(matches!(result, Err(refresh::RefreshError::Rejected)));
                }
                assert_eq!(read_spec(&mysql).await["oauthRegistrationId"], Value::Null);
                expire_refresh_fixture(&mysql).await;
                let provider = async {
                    let mut stream = read_refresh_request(&listener, "legacy-refresh").await;
                    respond_refresh(&mut stream, true, "new-access", "new-refresh").await;
                };
                let (renewed, ()) = tokio::join!(
                    refresh::refresh_with(&mysql, &app, USER_ID, &config),
                    provider
                );
                assert_eq!(
                    renewed.unwrap().connection.oauth_registration_id,
                    Some(9002)
                );
            }
            let final_row = db::find_connector_connection(&mysql, &app.slug, USER_ID)
                .await
                .unwrap()
                .unwrap();
            let final_connection =
                super::super::connection::ConnectorConnection::from_row(&final_row);
            assert_eq!(
                final_connection.refresh_token().as_deref(),
                Some("new-refresh")
            );
            assert_eq!(final_connection.oauth_registration_id, Some(9002));
        }
    }
}

async fn expire_refresh_fixture(mysql: &MysqlService) {
    mysql.execute(
        "UPDATE kinds SET json = JSON_SET(json, '$.spec.expiresAt', '2020-01-01T00:00:00') WHERE kind = 'ConnectorConnection'",
        (),
    ).await.unwrap();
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
    .expect("refresh request must use the frozen client and current token");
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

async fn legacy_refresh_write(
    mysql: &MysqlService,
    id: i64,
    success: bool,
    expected: &str,
    expected_access: &str,
) -> u64 {
    if !success {
        return mysql.execute(
            "UPDATE kinds SET json = JSON_SET(json, '$.spec.refreshTokenEncrypted', CAST('null' AS JSON), '$.spec.status', 'expired')
             WHERE id = ? AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.refreshTokenEncrypted')) = ?",
            (id, expected),
        ).await.unwrap().rows_affected;
    }
    // Mirror develop's whole-document write and its recovery of a rejected grant.
    let encrypt = |value| crate::sensitive_data::encrypt_sensitive_data(value).unwrap();
    let document = json!({"spec": {"status": "connected", "expiresAt": "2035-01-01T00:00:00",
        "accessTokenEncrypted": encrypt("legacy-access"),
        "refreshTokenEncrypted": encrypt("legacy-refresh")}});
    mysql.execute(
        "UPDATE kinds SET json = CAST(? AS JSON) WHERE id = ? AND (
           JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.refreshTokenEncrypted')) = ? OR
           (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.refreshTokenEncrypted')), '') IN ('', 'null')
            AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.status')) = 'expired'
            AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.accessTokenEncrypted')) = ?))",
        (crate::json_compat::python_json_value(&document), id, expected, expected_access),
    ).await.unwrap().rows_affected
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
            db::find_oauth_registration(&mysql, Some(9002), app.id, &app.slug, false)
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

async fn bind_registration(mysql: &MysqlService, app: &ConnectorApp, endpoint: &str) {
    let client = crate::sensitive_data::encrypt_sensitive_data(
        &json!({"token_endpoint": endpoint, "client_id": "fixture", "resource": app.mcp_url, "redirect_uri": LEGACY_CALLBACK})
            .to_string(),
    )
    .unwrap();
    let app_spec = json!({"spec": {"authType": "oauth2", "enabled": true,
        "oauthClientRegistrations": {"other": 9003}, "oauthClientEncrypted": client,
        "legacyDcrRegistrationId": 9002}});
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
