// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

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
        app.oauth_client_encrypted = Some(
            crate::sensitive_data::encrypt_sensitive_data(
                &json!({"token_endpoint": endpoint, "client_id": "fixture"}).to_string(),
            )
            .unwrap(),
        );
        // Serve one exchange. A database update during the exchange models a
        // different process changing the grant without taking the local lock.
        let provider_mysql = mysql.clone();
        let provider = async move {
            let (mut stream, _) = listener.accept().await.unwrap();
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
        };
        let (first, second, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(
                refresh::refresh(&mysql, &app, USER_ID),
                refresh::refresh(&mysql, &app, USER_ID),
                provider
            )
        })
        .await
        .unwrap();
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
