// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::future::Future;
use std::sync::{Arc, Mutex};

use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tracing::instrument::WithSubscriber;

use super::*;

/// Serve one HTTP response so the token request hits a real socket.
async fn serve_response(response: &'static str) -> String {
    serve_owned_response(response.to_string()).await
}

/// [`serve_response`] for a response assembled at runtime.
async fn serve_owned_response(response: String) -> String {
    serve_response_after(response, Duration::ZERO).await
}

async fn serve_response_after(response: String, delay: Duration) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buffer = [0_u8; 2048];
            let _ = stream.read(&mut buffer).await;
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let _ = stream.write_all(response.as_bytes()).await;
        }
    });
    format!("http://{address}/oauth/token")
}

#[tokio::test]
async fn token_endpoint_unstructured_4xx_keeps_the_grant() {
    let endpoint = serve_response(
        "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
    )
    .await;
    let error = request_tokens("documents", &endpoint, &[("grant_type", "refresh_token")])
        .await
        .unwrap_err();
    assert!(matches!(error, RefreshError::Provider(_)));
}

#[tokio::test]
async fn token_endpoint_invalid_client_keeps_the_grant() {
    let body = r#"{"error":"invalid_client"}"#;
    let endpoint = serve_owned_response(format!(
        "HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )).await;
    let error = request_tokens("documents", &endpoint, &[("grant_type", "refresh_token")])
        .await
        .unwrap_err();
    assert!(matches!(error, RefreshError::Provider(_)));
}

#[tokio::test]
async fn token_endpoint_transient_status_does_not_wait_for_a_stalled_body() {
    let redirect_target = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    redirect_target.set_nonblocking(true).unwrap();
    let redirect_location = format!(
        "http://{}/oauth/token",
        redirect_target.local_addr().unwrap()
    );
    for status in [
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::SERVICE_UNAVAILABLE,
        StatusCode::TEMPORARY_REDIRECT,
    ] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/oauth/token", listener.local_addr().unwrap());
        let (release, hold) = tokio::sync::oneshot::channel::<()>();
        let location = if status.is_redirection() {
            format!("location: {redirect_location}\r\n")
        } else {
            String::new()
        };
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 2048];
            assert!(stream.read(&mut buffer).await.unwrap() > 0);
            let headers = format!("HTTP/1.1 {status}\r\n{location}content-length: 64\r\n\r\n");
            stream.write_all(headers.as_bytes()).await.unwrap();
            let _ = hold.await;
        });
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            request_tokens("documents", &endpoint, &[("grant_type", "refresh_token")]),
        )
        .await;
        drop(release);
        server.await.unwrap();
        let result = result.expect("refresh must return without waiting for the error body");
        let message = format!("token endpoint answered {status}");
        if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
            assert!(
                matches!(result, Err(RefreshError::ProviderUncertain(value)) if value == message)
            );
        } else {
            assert!(matches!(result, Err(RefreshError::Provider(value)) if value == message));
        }
    }
    assert_eq!(
        redirect_target.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock,
        "a token exchange must not contact the redirect target"
    );
}

#[tokio::test]
async fn dynamic_token_redirect_keeps_the_post_and_uses_the_same_origin() {
    for status in [
        StatusCode::TEMPORARY_REDIRECT,
        StatusCode::PERMANENT_REDIRECT,
        StatusCode::FOUND,
    ] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
        let allowed = status != StatusCode::FOUND;
        let provider = async {
            for path in if allowed {
                &["/token", "/replacement"][..]
            } else {
                &["/token"][..]
            } {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !String::from_utf8_lossy(&request).contains("refresh_token=fixture") {
                    assert!(stream.read_buf(&mut request).await.unwrap() > 0);
                }
                assert!(String::from_utf8_lossy(&request).starts_with(&format!("POST {path} ")));
                let response = if *path == "/token" {
                    format!(
                        "HTTP/1.1 {status}\r\nlocation: /replacement\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                    )
                } else {
                    let body = r#"{"access_token":"updated","refresh_token":"rotated"}"#;
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                };
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        };

        let (outcome, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(
                request_tokens("documents", &endpoint, &[("refresh_token", "fixture")]),
                provider
            )
        })
        .await
        .expect("refresh and redirect test server should complete");
        if allowed {
            assert_eq!(outcome.unwrap().access_token, "updated");
        } else {
            assert!(matches!(outcome, Err(RefreshError::Provider(_))));
        }
    }
}

#[tokio::test]
async fn connect_failure_after_following_redirect_leaves_rotation_uncertain() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/token", listener.local_addr().unwrap());
    let provider = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !String::from_utf8_lossy(&request).contains("refresh_token=fixture") {
            assert!(stream.read_buf(&mut request).await.unwrap() > 0);
        }
        drop(listener);
        stream
            .write_all(b"HTTP/1.1 307 Temporary Redirect\r\nlocation: /replacement\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
    };
    let form = &[("refresh_token", "fixture")];
    let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(request_tokens("documents", &endpoint, form), provider)
    })
    .await
    .expect("the redirect target should refuse the second connection");
    assert!(matches!(result, Err(RefreshError::ProviderUncertain(_))));
    assert!(matches!(
        request_tokens("documents", &endpoint, form).await,
        Err(RefreshError::Provider(stage)) if stage == "connect"
    ));
}

#[tokio::test]
async fn oversized_chunked_oauth_errors_might_hide_a_rotation() {
    let body = format!(
        "{{\"error\":\"invalid_grant\",\"padding\":\"{}\",\"refresh_token\":\"private-replacement\"}}",
        "x".repeat(MAX_TOKEN_RESPONSE_BYTES)
    );
    let endpoint = serve_owned_response(format!(
        "HTTP/1.1 400 Bad Request\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
        body.len()
    ))
    .await;
    let capture = RefreshLogCapture::default();
    let result = capture
        .capture(request_tokens("documents", &endpoint, &[]))
        .await;
    assert!(
        matches!(result, Err(RefreshError::ProviderUncertain(stage)) if stage == "response_too_large")
    );
    let events = capture.0.lock().unwrap();
    assert!(events.iter().any(|event| {
        event.contains("failure_stage=\"response_too_large\"")
            && event.contains("upstream_http_status=400")
    }));
    assert!(events.iter().all(|event| !event.contains("invalid_grant")));
    assert!(
        events
            .iter()
            .all(|event| !event.contains("private-replacement"))
    );
}

#[tokio::test]
async fn a_rate_limited_grant_is_reused_for_a_successful_retry() {
    let body = r#"{"error":"invalid_grant","error_description":"private-throttle-body"}"#;
    let limited = serve_owned_response(format!(
        "HTTP/1.1 429 Too Many Requests\r\nretry-after: 1\r\nx-acs-request-id: private/request/id\r\nx-request-id: retry-42\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    ))
    .await;
    let capture = RefreshLogCapture::default();
    let error = capture
        .capture(crate::with_request_id(
            Some(crate::LogRequestId(Some("retry-client-42"))),
            request_tokens(
                "documents",
                &limited,
                &[("refresh_token", "original-refresh")],
            ),
        ))
        .await
        .unwrap_err();
    assert!(matches!(error, RefreshError::Provider(_)));
    {
        let events = capture.0.lock().unwrap();
        let log = events
            .iter()
            .find(|event| event.contains("upstream_http_status=429"))
            .expect("throttling emitted a structured event");
        let fields = log.split_whitespace().collect::<Vec<_>>();
        assert!(fields.contains(&"connector=\"documents\""));
        assert!(fields.contains(&"request_id=\"retry-client-42\""));
        assert!(fields.contains(&"upstream_request_id=\"retry-42\""));
        assert!(fields.contains(&"retry_after_seconds=1"));
        assert!(fields.contains(&"json_body_parsed=true"));
        assert!(!events.iter().any(|event| {
            event.contains("private")
                || event.contains("invalid_grant")
                || event.contains("original-refresh")
        }));
    }
    let body =
        r#"{"access_token":"renewed-access","refresh_token":"renewed-refresh","expires_in":3600}"#;
    let endpoint = serve_owned_response(format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    ))
    .await;
    let grant = request_tokens(
        "documents",
        &endpoint,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", "original-refresh"),
        ],
    )
    .await
    .expect("the original grant can refresh after throttling clears");
    assert_eq!(grant.access_token, "renewed-access");
    assert_eq!(grant.refresh_token.as_deref(), Some("renewed-refresh"));
}

#[tokio::test]
async fn a_rate_limit_response_with_rotation_has_an_uncertain_outcome() {
    let body = r#"{"error":"rate_limited","refresh_token":"replacement"}"#;
    let endpoint = serve_owned_response(format!(
        "HTTP/1.1 429 Too Many Requests\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    ))
    .await;
    assert!(matches!(
        request_tokens("documents", &endpoint, &[]).await,
        Err(RefreshError::ProviderUncertain(_))
    ));
}

/// A rejection clears exactly the grant it replaced, and only while that
/// grant is still stored.
#[tokio::test]
async fn rejection_is_conditional_on_the_replaced_grant() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();

    let updated = reject_if_grant(&mysql, 42, "refresh-ciphertext")
        .await
        .unwrap();
    assert_eq!(updated, 0, "the capture reports no affected rows");

    let writes = mysql.writes();
    assert_eq!(writes.len(), 1);
    let sql = &writes[0].sql;
    assert!(sql.contains("JSON_SET"), "{sql}");
    assert!(
        sql.contains("'$.spec.refreshTokenEncrypted', CAST('null' AS JSON)"),
        "{sql}"
    );
    assert!(sql.contains("'$.spec.status', 'expired'"), "{sql}");
    assert!(
        sql.contains("JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.refreshTokenEncrypted')) = ?"),
        "{sql}"
    );
    // The old access token is left for the runtime to reject, exactly like
    // `clear_refresh_token` does.
    assert!(!sql.contains("accessTokenEncrypted"), "{sql}");
}

/// A renewed grant is written while the credential it replaces is still the
/// stored one, or when a competing rejection already cleared that same
/// credential for this attempt's access token.
#[tokio::test]
async fn renewal_is_conditional_on_the_replaced_grant() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();
    let document = json!({"spec": {"status": "connected"}});

    write_json_if_grant(
        &mysql,
        42,
        &document,
        "refresh-ciphertext",
        "access-ciphertext",
        Some((7, 8)),
    )
    .await
    .unwrap();

    let writes = mysql.writes();
    assert_eq!(writes.len(), 1);
    let sql = &writes[0].sql;
    assert!(sql.contains("CAST(? AS JSON)"), "{sql}");
    assert!(
        sql.contains(
            "JSON_UNQUOTE(JSON_EXTRACT(grant_row.json, '$.spec.refreshTokenEncrypted')) = ?"
        ),
        "{sql}"
    );
    // The delayed rotation still applies after a competing `invalid_grant`
    // cleared this attempt's grant.
    assert!(sql.contains("'$.spec.status')) = 'expired'"), "{sql}");
    assert!(
        sql.contains("JSON_UNQUOTE(JSON_EXTRACT(grant_row.json, '$.spec.accessTokenEncrypted'))"),
        "{sql}"
    );
}

fn client() -> StoredClient {
    StoredClient {
        token_endpoint: "https://provider.example.invalid/oauth/token".to_string(),
        client_id: "client-1".to_string(),
        resource: Some("https://mcp.example.invalid/doc".to_string()),
    }
}

fn app_row(slug: &str, spec: Value) -> ConnectorApp {
    let row = KindRow {
        kinds_id: 7,
        kinds_user_id: 0,
        kinds_kind: "ConnectorApp".to_string(),
        kinds_name: slug.to_string(),
        kinds_namespace: "system".to_string(),
        kinds_json: brz_mysql::Json(
            Value::Object(
                [
                    (
                        "kind".to_string(),
                        Value::String("ConnectorApp".to_string()),
                    ),
                    ("spec".to_string(), spec),
                ]
                .into_iter()
                .collect(),
            )
            .into(),
        ),
        kinds_is_active: true,
        kinds_created_at: chrono::NaiveDateTime::default(),
        kinds_updated_at: chrono::NaiveDateTime::default(),
    };
    super::super::service::row_to_app(&row)
}

fn github_config() -> OAuthConfig {
    OAuthConfig {
        github_client_id: "gh-client".to_string(),
        github_client_key: "gh-secret".to_string(),
        github_token_endpoint: GITHUB_TOKEN_URL.to_string(),
    }
}

/// GitHub refreshes through the first-party OAuth app: it stores no
/// dynamic registration, so the DCR lookup must not be attempted.
#[test]
fn github_uses_the_first_party_client() {
    let config = github_config();
    let request = github_token_request(&config).expect("GitHub is configured");
    assert_eq!(request.endpoint(&config), GITHUB_TOKEN_URL);
    assert_eq!(
        request.form("ghr_token"),
        vec![
            ("client_id", "gh-client"),
            (GITHUB_CLIENT_KEY_FIELD, "gh-secret"),
            ("grant_type", "refresh_token"),
            ("refresh_token", "ghr_token"),
        ]
    );
}

/// `_require_github_config`: an unconfigured deployment cannot refresh.
#[test]
fn github_without_configuration_is_unavailable() {
    let config = OAuthConfig {
        github_client_id: String::new(),
        github_client_key: "gh-secret".to_string(),
        github_token_endpoint: GITHUB_TOKEN_URL.to_string(),
    };
    assert!(matches!(
        github_token_request(&config),
        Err(RefreshError::Unavailable)
    ));
}

/// The dedicated GitHub branch renews a live grant over a real socket: the
/// first-party form goes to the configured endpoint and the token response
/// decodes into a usable grant.
#[tokio::test]
async fn github_exchanges_a_valid_grant_over_http() {
    let body = r#"{"access_token":"gh-access","refresh_token":"gh-refresh-new","token_type":"bearer","expires_in":28800,"scope":"repo read:org"}"#;
    let endpoint = serve_owned_response(format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    ))
    .await;
    let config = OAuthConfig {
        github_client_id: "gh-client".to_string(),
        github_client_key: "gh-secret".to_string(),
        github_token_endpoint: endpoint,
    };
    let request = github_token_request(&config).expect("GitHub is configured");

    let started = Utc::now().naive_utc();
    let grant = request_tokens(
        "github",
        request.endpoint(&config),
        &request.form("ghr-old"),
    )
    .await
    .expect("the GitHub endpoint issued a grant");

    assert_eq!(grant.access_token, "gh-access");
    assert_eq!(grant.refresh_token.as_deref(), Some("gh-refresh-new"));
    let ttl = ChronoDuration::seconds(28800);
    assert!((started + ttl..=Utc::now().naive_utc() + ttl).contains(&grant.expires_at.unwrap()));
    assert_eq!(
        grant.granted_scopes,
        Some(vec!["repo".into(), "read:org".into()])
    );
}

/// The same exchange surfaces a revoked GitHub grant as a rejection.
#[tokio::test]
async fn github_reports_a_revoked_grant_as_rejected() {
    let body = r#"{"error":"bad_refresh_token"}"#;
    let endpoint = serve_owned_response(format!(
        "HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    ))
    .await;
    let config = OAuthConfig {
        github_client_id: "gh-client".to_string(),
        github_client_key: "gh-secret".to_string(),
        github_token_endpoint: endpoint,
    };
    let request = github_token_request(&config).expect("GitHub is configured");

    let error = request_tokens(
        "github",
        request.endpoint(&config),
        &request.form("ghr-old"),
    )
    .await
    .unwrap_err();

    assert!(matches!(error, RefreshError::Rejected));
}

/// Every other app still requires its stored dynamic registration.
#[tokio::test]
async fn other_apps_require_a_stored_registration() {
    let app = app_row(
        "dingtalk_docs",
        json!({
            "name": "DingTalk Docs",
            "mcpUrl": "https://mcp.example.invalid/doc",
            "enabled": true,
            "authType": "oauth2",
            "transport": "streamable-http",
            "visibility": "all",
            "description": "d",
            "allowedRoles": [],
            "toolAllowlist": []
        }),
    );
    assert!(matches!(
        token_request(
            &crate::sql_test_support::KindQueryCapture::writing(),
            &app,
            &connection(Some("old")),
            &github_config()
        )
        .await,
        Err(RefreshError::Unavailable)
    ));
}

fn kind_row(document: Value) -> KindRow {
    KindRow {
        kinds_id: 42,
        kinds_user_id: 128,
        kinds_kind: "ConnectorConnection".to_string(),
        kinds_name: "dingtalk_docs".to_string(),
        kinds_namespace: "system".to_string(),
        kinds_json: brz_mysql::Json(document.into()),
        kinds_is_active: true,
        kinds_created_at: chrono::NaiveDateTime::default(),
        kinds_updated_at: chrono::NaiveDateTime::default(),
    }
}

fn connection_document() -> Value {
    json!({
        "spec": {
            "status": "connected",
            "accessTokenEncrypted": "access",
            "refreshTokenEncrypted": "refresh",
            "toolSummaries": [{"name": "old__tool", "rawToolName": "tool"}],
            "toolsDiscoveredAt": "2026-01-01T00:00:00+00:00",
            "lastError": null,
        }
    })
}

/// A rejected credential flips the status while the same statement leaves
/// every credential member untouched.
#[tokio::test]
async fn a_rejected_credential_marks_the_connection_expired() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();
    let row = kind_row(connection_document());

    write_discovery_state(
        &mysql,
        &row,
        "access",
        &DiscoveryState {
            last_error: Some("MCP server returned status 401"),
            expired: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let writes = mysql.writes();
    assert_eq!(writes.len(), 1);
    let sql = &writes[0].sql;
    assert!(sql.contains("JSON_SET"), "{sql}");
    assert!(sql.contains("'$.spec.lastError'"), "{sql}");
    assert!(sql.contains("'$.spec.status', 'expired'"), "{sql}");
    // The grant and the cached surface survive the patch.
    assert!(
        !sql.split("WHERE")
            .next()
            .unwrap()
            .contains("accessTokenEncrypted"),
        "{sql}"
    );
    assert!(sql.contains("AND is_active = 1"), "{sql}");
    assert_eq!(writes[0].args, 3);
    assert!(!sql.contains("refreshTokenEncrypted"), "{sql}");
    assert!(!sql.contains("toolSummaries"), "{sql}");
    assert!(!sql.contains("json = ?"), "{sql}");
}

/// A successful pass replaces the cached surface through the same partial
/// patch, so a rotated grant written meanwhile stays in place.
#[tokio::test]
async fn a_recovered_upstream_replaces_the_cached_surface() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();
    let row = kind_row(connection_document());
    let summaries = vec![json!({
        "name": "dingtalk_docs__new_tool",
        "title": null,
        "description": "d",
        "rawToolName": "new_tool",
        "inputSchema": {"type": "object"},
    })];

    write_discovery_state(
        &mysql,
        &row,
        "access",
        &DiscoveryState {
            discovered_at: Some("2026-10-28T10:00:00+00:00"),
            tool_summaries: Some(&summaries),
            last_error: None,
            expired: false,
        },
    )
    .await
    .unwrap();

    let writes = mysql.writes();
    assert_eq!(writes.len(), 1);
    let sql = &writes[0].sql;
    assert!(sql.contains("JSON_SET"), "{sql}");
    assert!(sql.contains("'$.spec.toolsDiscoveredAt'"), "{sql}");
    assert!(sql.contains("'$.spec.toolSummaries'"), "{sql}");
    assert!(
        sql.contains("'$.spec.lastError', CAST('null' AS JSON)"),
        "{sql}"
    );
    assert!(
        !sql.split("WHERE")
            .next()
            .unwrap()
            .contains("accessTokenEncrypted"),
        "{sql}"
    );
    assert!(sql.contains("AND is_active = 1"), "{sql}");
    assert!(!sql.contains("refreshTokenEncrypted"), "{sql}");
    assert!(!sql.contains("expiresAt"), "{sql}");
    assert!(!sql.contains("json = ?"), "{sql}");
}

/// `mark_expired` patches only the status member.
#[tokio::test]
async fn marking_a_connection_expired_keeps_the_grant() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();

    reject_credential_if_current(&mysql, 42, "access-ciphertext", None)
        .await
        .unwrap();

    let writes = mysql.writes();
    assert_eq!(writes.len(), 1);
    let sql = &writes[0].sql;
    assert!(sql.contains("'$.spec.status', 'expired'"), "{sql}");
    assert!(!sql.contains("refreshTokenEncrypted"), "{sql}");
    assert_eq!(writes[0].first_integer, Some(42));
}

/// A late upstream 401 only expires the access token that produced it.
#[tokio::test]
async fn a_rejected_credential_update_is_conditional_on_its_grant() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();

    reject_credential_if_current(&mysql, 42, "access-ciphertext", None)
        .await
        .unwrap();

    let writes = mysql.writes();
    assert_eq!(writes.len(), 1);
    let sql = &writes[0].sql;
    assert!(sql.contains("'$.spec.status', 'expired'"), "{sql}");
    assert!(sql.contains("accessTokenEncrypted"), "{sql}");
    assert!(sql.contains("= ?"), "{sql}");
}

fn connection(refresh_token_encrypted: Option<&str>) -> ConnectorConnection {
    ConnectorConnection {
        slug: "github".into(),
        status: "connected".to_string(),
        external_account_name: Some("chenbo".to_string()),
        granted_scopes: vec!["b".to_string(), "a".to_string()],
        expires_at: None,
        access_token_encrypted: String::new(),
        refresh_token_encrypted: refresh_token_encrypted.map(str::to_owned),
        oauth_registration_id: None,
        legacy_unbound: false,
        legacy_access_allowed: false,
        token_type: "Bearer".to_string(),
        tool_summaries: Vec::new(),
        tools_discovered_at: None,
        last_error: None,
    }
}

/// `client_id`, `grant_type`, `refresh_token`, then `resource`.
#[test]
fn refresh_form_matches_the_source_field_order() {
    assert_eq!(
        refresh_form(&client(), "mcpr_token"),
        vec![
            ("client_id", "client-1"),
            ("grant_type", "refresh_token"),
            ("refresh_token", "mcpr_token"),
            ("resource", "https://mcp.example.invalid/doc"),
        ]
    );
}

/// A registration without a resource omits the member entirely.
#[test]
fn refresh_form_omits_an_empty_resource() {
    let mut client = client();
    client.resource = Some(String::new());
    assert_eq!(refresh_form(&client, "t").len(), 3);
}

/// `scope.replace(",", " ").split()`.
#[test]
fn grant_scopes_split_on_commas_and_whitespace() {
    let grant = parse_grant(&json!({
        "access_token": "a",
        "scope": "doc.read, doc.write  openid",
    }))
    .unwrap();
    assert_eq!(
        grant.granted_scopes.unwrap(),
        vec!["doc.read", "doc.write", "openid"]
    );
}

#[derive(Clone, Default)]
struct RefreshLogCapture(Arc<Mutex<Vec<String>>>);

impl RefreshLogCapture {
    async fn capture<F: Future>(&self, future: F) -> F::Output {
        // Keep a second registered dispatcher so other tests cannot cache this
        // callsite as disabled under their unscoped default.
        let _inactive = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        future.with_subscriber(self.clone()).await
    }
}

struct RefreshLogFields<'a>(&'a mut Vec<String>);

impl tracing::field::Visit for RefreshLogFields<'_> {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        self.0.push(format!("{}={value:?}", field.name()));
    }
}

impl tracing::Subscriber for RefreshLogCapture {
    fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
        true
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        let mut fields = Vec::new();
        event.record(&mut RefreshLogFields(&mut fields));
        self.0.lock().unwrap().push(fields.join(" "));
    }
}

/// Check the observable log against OAuth failures without leaking credentials.
#[tokio::test]
async fn unusable_success_responses_log_safe_diagnostics() {
    for (body, stage, code) in [
        (
            r#"{"error":"invalid_client","error_description":"private-provider-response"}"#,
            "invalid_grant_payload",
            Some("invalid_client"),
        ),
        (
            r#"{"error":"private-malformed-response""#,
            "decode_response",
            None,
        ),
    ] {
        let endpoint = serve_owned_response(format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-acs-request-id: upstream-200\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    ))
    .await;
        let capture = RefreshLogCapture::default();
        let result = capture
            .capture(crate::with_request_id(
                Some(crate::LogRequestId(Some("wegent-200"))),
                request_tokens(
                    "documents",
                    &endpoint,
                    &[("refresh_token", "private-token")],
                ),
            ))
            .await;
        if stage == "decode_response" {
            assert!(matches!(result, Err(RefreshError::ProviderUncertain(_))));
        } else {
            assert!(matches!(result, Err(RefreshError::Provider(_))));
        }
        let events = capture.0.lock().unwrap();
        let event = events
            .iter()
            .find(|event| event.contains("upstream_http_status=200"))
            .expect("unusable response retains upstream metadata");
        for field in [
            "connector=\"documents\"",
            "upstream_request_id=\"upstream-200\"",
            "request_id=\"wegent-200\"",
            &format!("failure_stage=\"{stage}\""),
        ] {
            assert!(
                event.split_whitespace().any(|value| value == field),
                "{event}"
            );
        }
        assert_eq!(
            event.split_whitespace().find_map(|field| field
                .strip_prefix("oauth_error_code=")
                .map(|value| value.trim_matches('"'))),
            code,
            "{event}"
        );
        assert!(events.iter().all(|event| !event.contains("private")));
    }
}

#[tokio::test]
async fn token_endpoint_rejects_grants_and_logs_safe_diagnostics() {
    for (status, status_code, code) in [
        ("200 OK", 200, "bad_refresh_token"),
        ("400 Bad Request", 400, "invalid_grant"),
    ] {
        let body = json!({
            "error": code,
            "error_description": "private-provider-response",
            "access_token": "private-response-token",
            "nested": {"client_secret": "private-nested-secret"}
        })
        .to_string();
        // A slow response must not put the form body into the HTTP slow log.
        let delay = if status_code == 400 {
            Duration::from_millis(1100)
        } else {
            Duration::ZERO
        };
        let endpoint = serve_response_after(format!(
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\nx-acs-request-id: upstream-42\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    ), delay)
    .await;
        let endpoint_with_query = format!("{endpoint}?key=private-query#private-fragment");
        let capture = RefreshLogCapture::default();
        let result = capture
        .capture(crate::with_request_id(
            Some(crate::LogRequestId(Some("1234abcd"))),
            request_tokens(
                "documents",
                &endpoint_with_query,
                &[
                    ("client_id", "private-client-id"),
                    ("grant_type", "refresh_token"),
                    ("refresh_token", "private-request-token"),
                    ("client_secret", "private-client-secret"),
                    ("resource", "https://user:private-password@example.com/mcp?key=private-resource-query"),
                ],
            ),
        ))
        .await;
        assert!(matches!(result, Err(RefreshError::Rejected)));
        let events = capture.0.lock().unwrap();
        let log = events
            .iter()
            .find(|event| event.contains("oauth_error_code="))
            .expect("the rejection emitted a structured event");
        for field in [
            "connector=\"documents\"".to_owned(),
            format!("upstream_http_status={status_code}"),
            format!("oauth_error_code=\"{code}\""),
            "request_id=\"1234abcd\"".to_owned(),
            "upstream_request_id=\"upstream-42\"".to_owned(),
            format!(
                "token_endpoint_origin=\"{}\"",
                endpoint.trim_end_matches("/oauth/token")
            ),
            format!(
                "token_endpoint_path_fingerprint=\"{}\"",
                hex_sha256(b"/oauth/token")
            ),
            "resource_origin=\"https://example.com\"".to_owned(),
            "grant_type=\"refresh_token\"".to_owned(),
            "request_refresh_token_present=true".to_owned(),
            "response_access_token_present=true".to_owned(),
            "response_refresh_token_present=false".to_owned(),
            "error_description_present=true".to_owned(),
        ] {
            assert!(log.split_whitespace().any(|entry| entry == field), "{log}");
        }
        assert!(!events.iter().any(|event| event.contains("private-")));
    }
}

/// A malformed response must not destroy a renewable grant.
#[test]
fn grant_without_access_token_keeps_the_grant() {
    assert!(matches!(
        parse_grant(&json!({"token_type": "bearer"})),
        Err(RefreshError::Provider(_))
    ));
}

#[test]
fn transient_or_configuration_oauth_errors_keep_the_grant() {
    for error in [
        "invalid_client",
        "invalid_request",
        "temporarily_unavailable",
        "server_error",
    ] {
        assert!(matches!(
            parse_grant(&json!({"error": error})),
            Err(RefreshError::Provider(_))
        ));
    }
}

/// The rewritten document keeps the account and scopes, sorts them, and
/// carries the new tokens plus a future expiry.
#[test]
fn payload_rewrites_tokens_and_sorts_scopes() {
    crate::sensitive_data::use_test_key();
    let grant = parse_grant(&json!({
        "access_token": "new-access",
        "refresh_token": "new-refresh",
        "token_type": "Bearer",
        "expires_in": 7200,
    }))
    .unwrap();
    let document =
        connection_payload("dingtalk_docs", &connection(Some("old")), &grant, "old").unwrap();
    let spec = &document["spec"];

    assert_eq!(spec["status"], json!("connected"));
    assert_eq!(spec["externalAccountName"], json!("chenbo"));
    assert_eq!(spec["grantedScopes"], json!(["a", "b"]));
    assert_eq!(spec["tokenType"], json!("Bearer"));
    assert!(
        spec["expiresAt"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    assert_eq!(
        decrypt_sensitive_data(spec["accessTokenEncrypted"].as_str().unwrap()).unwrap(),
        "new-access"
    );
    assert_eq!(
        decrypt_sensitive_data(spec["refreshTokenEncrypted"].as_str().unwrap()).unwrap(),
        "new-refresh"
    );
}

/// A response without a new refresh token keeps the one that was sent.
#[test]
fn payload_keeps_the_sent_refresh_token_when_the_response_omits_it() {
    crate::sensitive_data::use_test_key();
    let grant = parse_grant(&json!({"access_token": "new-access"})).unwrap();
    let document =
        connection_payload("dingtalk_docs", &connection(Some("old")), &grant, "sent").unwrap();
    assert_eq!(
        decrypt_sensitive_data(document["spec"]["refreshTokenEncrypted"].as_str().unwrap())
            .unwrap(),
        "sent"
    );
}

#[tokio::test]
async fn malformed_rotation_does_not_allow_reusing_the_sent_grant() {
    for body in [
        r#"{"access_token":"A1","refresh_token":{"value":"R1"}}"#,
        r#"{"access_token":"A1","refresh_token":""}"#,
        r#"{"access_token":"A1","refresh_token":"R1","expires_in":"invalid"}"#,
        r#"{"access_token":"A1","refresh_token":"R1","expires_in":315576000000}"#,
        r#"{"access_token":1,"refresh_token":"R1"}"#,
        r#"{"error":"temporarily_unavailable","refresh_token":"R1"}"#,
        r#"{"error":"invalid_grant","refresh_token":"R1"}"#,
    ] {
        let endpoint = serve_owned_response(format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )).await;
        assert!(matches!(
            request_tokens("documents", &endpoint, &[("refresh_token", "R0")]).await,
            Err(RefreshError::ProviderUncertain(_))
        ));
    }
}
