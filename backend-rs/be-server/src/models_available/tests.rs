// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};
use transport::{NETWORK_FAILURE, address, prepare};

#[test]
fn application_registers_one_post_route() {
    let methods =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|r| r.path == "/api/models/fetch-available-models")
            .map(|r| r.methods)
            .collect::<Vec<_>>();
    assert_eq!(methods, [1 << 5]);
}

#[test]
fn dictionary_body_errors_use_application_validation_format() {
    for (bytes, kind) in [
        (b"".as_slice(), "missing"),
        (b"null", "missing"),
        (b"[]", "dict_type"),
        (b"{", "json_invalid"),
    ] {
        let error = body_dict(None, bytes).unwrap_err();
        assert_eq!(error.status().as_u16(), 422);
        assert_eq!(error.body_json()["errors"][0]["type"], kind);
    }
    assert!(body_dict(Some("text/plain"), b"{}").is_err());
    assert_eq!(
        body_dict(Some("application/problem+json; charset=UTF-8"), b"{}").unwrap(),
        json!({})
    );
}

#[tokio::test]
async fn missing_and_unsupported_providers_return_business_errors() {
    let client = client().unwrap();
    for body in [
        json!({}),
        json!({"provider_type":"openai","api_key":""}),
        json!({"provider_type":null,"api_key":"example"}),
    ] {
        assert_eq!(
            discover(&client, &body).await,
            json!({"success":false,"message":"Missing required fields: provider_type, api_key","models":[]})
        );
    }
    assert_eq!(
        discover(
            &client,
            &json!({"provider_type":"other","api_key":"example"})
        )
        .await,
        json!({"success":false,"message":"Unsupported provider type: other","models":[]})
    );
}

#[test]
fn default_urls_and_authentication_are_provider_specific() {
    for name in ["openai", "custom"] {
        let (url, headers) = prepare(
            Provider::parse(&json!(name)).unwrap(),
            &json!({"api_key":"${UNCHANGED}","custom_headers":42}),
        )
        .unwrap();
        assert_eq!(url.as_str(), "https://api.openai.com/v1/models");
        assert_eq!(headers["authorization"], "Bearer ${UNCHANGED}");
        assert!(!headers.contains_key("cookie"));
    }
    let (url, h) = prepare(Provider::Anthropic, &json!({"api_key":"example"})).unwrap();
    assert_eq!(url.as_str(), "https://api.anthropic.com/v1/models");
    assert_eq!(h["anthropic-version"], "2023-06-01");
    assert_eq!(h["x-api-key"], "example");
    let (url, h) = prepare(Provider::Gemini, &json!({"api_key":"a b&c+"})).unwrap();
    assert_eq!(
        url.as_str(),
        "https://generativelanguage.googleapis.com/v1/models?key=a+b%26c%2B"
    );
    assert!(!h.contains_key("authorization"));
    assert_eq!(
        address(Provider::OpenAi, Some("http://10.0.0.4:5000/llm/"))
            .unwrap()
            .path(),
        "/llm//models"
    );
}

#[test]
fn unsafe_targets_and_framing_headers_are_rejected() {
    for base in [
        "file:///tmp",
        "https://",
        "http:///missing-authority",
        "http://127.0.0.1",
        "http://[::ffff:169.254.169.254]",
        "http://metadata.google.internal.",
        "http://169.254.169.254",
        "https://user@example.test",
        "http://localhost",
        "https://example.test?key=x",
        "https://example.test/#a",
        "http://[fd00:ec2::254]",
    ] {
        assert!(address(Provider::OpenAi, Some(base)).is_err());
    }
    for name in [
        "Host",
        "Content-Length",
        "tRaNsFeR-EnCoDiNg",
        "Proxy-Authorization",
        "x-bad\r\n",
    ] {
        assert!(
            prepare(
                Provider::OpenAi,
                &json!({"api_key":"example","custom_headers":{(name):"bad"}})
            )
            .is_err()
        );
    }
    assert!(prepare(Provider::OpenAi, &json!({"api_key":"example","base_url":5})).is_err());
    assert_eq!(
        prepare(
            Provider::OpenAi,
            &json!({"api_key":"example","custom_headers":{"x":42}})
        )
        .unwrap_err(),
        "Header value must be str or bytes, not <class 'int'>"
    );
    assert!(prepare(Provider::OpenAi, &json!({"api_key":"x\r\ny"})).is_err());
}

// A local listener and a fixed name override exercise the real provider
// request, with no DNS or external network dependency.
async fn exchange(provider: &str, headers: Value, status: u16, response: &str) -> (String, Value) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let client = transport::builder()
        .configure(|b| b.resolve("catalog.test", addr))
        .build()
        .unwrap();
    let input = json!({"provider_type":provider,"base_url":format!("http://catalog.test:{}/proxy",addr.port()),"api_key":"a+b","custom_headers":headers});
    let upstream = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut request = String::new();
        while !request.ends_with("\r\n\r\n") {
            assert!(reader.read_line(&mut request).await.unwrap() > 0);
        }
        stream.write_all(format!("HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nLocation: /next\r\nConnection: close\r\n\r\n{response}",response.len()).as_bytes()).await.unwrap();
        request
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(upstream, discover(&client, &input))
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn openai_and_custom_preserve_order_null_fields_and_header_overrides() {
    for provider in ["openai", "custom"] {
        let (req, reply) = exchange(
            provider,
            json!({"Authorization":"override","x-custom":"one"}),
            200,
            r#"{"data":[{"id":"z","owned_by":"a","created":11,"name":"ignore"},{"id":"a"}]}"#,
        )
        .await;
        assert!(req.starts_with("GET /proxy/models HTTP/1.1"));
        assert!(req.contains("authorization: override\r\n"));
        assert!(!req.contains("Bearer"));
        assert!(req.contains("x-custom: one\r\n"));
        assert_eq!(
            reply,
            json!({"success":true,"models":[{"id":"z","name":"z","created":11,"owned_by":"a"},{"id":"a","name":"a","created":null,"owned_by":null}]})
        );
    }
}

#[tokio::test]
async fn anthropic_and_gemini_names_and_key_placement() {
    let (req, reply) = exchange(
        "anthropic",
        json!({"anthropic-version":"custom"}),
        200,
        r#"{"data":[{"id":"x","display_name":"","created_at":"today"},{"display_name":"Z"}]}"#,
    )
    .await;
    assert!(req.starts_with("GET /proxy/v1/models HTTP/1.1"));
    assert!(req.contains("anthropic-version: custom\r\n"));
    assert!(req.contains("x-api-key: a+b\r\n"));
    assert_eq!(
        reply,
        json!({"success":true,"models":[{"id":"x","name":"x","created":"today"},{"id":null,"name":"Z","created":null}]})
    );
    let (req, reply) = exchange(
        "gemini",
        json!({"x-provider":"custom"}),
        200,
        r#"{"models":[{"name":"models/alpha","displayName":"A"},{"name":"models/beta"},{}]}"#,
    )
    .await;
    assert!(req.starts_with("GET /proxy/v1/models?key=a%2Bb HTTP/1.1"));
    assert!(!req.contains("authorization:"));
    assert!(req.contains("x-provider: custom"));
    assert_eq!(
        reply,
        json!({"success":true,"models":[{"id":"alpha","name":"A"},{"id":"beta","name":"beta"},{"id":"","name":""}]})
    );
}

#[tokio::test]
async fn http_and_json_errors_never_echo_the_response() {
    for (status, message) in [
        (401, "API Key authentication failed"),
        (403, "Permission denied"),
        (404, "API endpoint not found"),
        (302, "HTTP error 302"),
        (503, "HTTP error 503"),
        (200, "Expecting value: line 1 column 1 (char 0)"),
    ] {
        let (_, reply) = exchange("openai", Value::Null, status, "<html>").await;
        assert_eq!(
            reply,
            json!({"success":false,"message":message,"models":[]})
        );
    }
    assert_eq!(
        Provider::Gemini
            .project(&json!({"models":[{"name":null}]}))
            .unwrap_err(),
        "'NoneType' object has no attribute 'replace'"
    );
    assert_eq!(
        Provider::Anthropic
            .project(&json!({"data":[false]}))
            .unwrap_err(),
        "'bool' object has no attribute 'get'"
    );
    assert_eq!(
        Provider::OpenAi.project(&json!({"data":null})).unwrap_err(),
        "'NoneType' object is not iterable"
    );
    assert!(Provider::OpenAi.project(&json!({})).unwrap().is_empty());
}

#[tokio::test]
async fn short_test_client_timeout_returns_network_error_for_every_provider() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    // The listener deliberately never sends headers.
    let client = transport::builder()
        .timeout(Duration::from_millis(80))
        .configure(|b| b.resolve("catalog.test", addr))
        .build()
        .unwrap();
    for provider in ["openai", "custom", "gemini", "anthropic"] {
        let input = json!({"provider_type":provider,"api_key":"example","base_url":format!("http://catalog.test:{}",addr.port())});
        let reply = tokio::time::timeout(Duration::from_secs(2), discover(&client, &input))
            .await
            .unwrap();
        assert_eq!(
            reply,
            json!({"success":false,"message":NETWORK_FAILURE,"models":[]})
        );
    }
}

#[tokio::test]
async fn registered_handler_authenticates_before_contacting_provider() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    let fixture = MysqlRows::start_results(|_| {
        let row = vec![
            ("users_id", Cell::I32(11)),
            ("users_user_name", Cell::Text("test-user".into())),
            ("users_password_hash", Cell::Text(String::new())),
            ("users_email", Cell::Null),
            ("users_git_info", Cell::Text("{}".into())),
            ("users_is_active", Cell::I8(1)),
            ("users_role", Cell::Text("user".into())),
            ("users_auth_source", Cell::Text("local".into())),
            ("users_preferences", Cell::Text("{}".into())),
            ("users_created_at", Cell::DateTime),
            ("users_updated_at", Cell::DateTime),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let mut app = crate::app_test_support::app(fixture.mysql.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    std::sync::Arc::get_mut(&mut app)
        .unwrap()
        .model_discovery_http = transport::builder()
        .configure(|b| b.resolve("catalog.test", addr))
        .build()
        .unwrap();
    let router = brz_http_server::handlers!(
        state = app.clone(),
        attachment_http = app.attachment_http.clone(),
        mysql = app.mysql.clone()
    )
    .unwrap();
    let server = brz_http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        router,
        crate::auth::AppAuthenticator::new(app.authentication_services()),
    )
    .await
    .unwrap();
    let endpoint = format!(
        "http://{}/api/models/fetch-available-models",
        server.local_addr().unwrap()
    );
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(server.serve_until(async {
        let _ = stopped.await;
    }));
    let client = brz_http::Client::builder()
        .configure(|b| b.no_proxy())
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let request = || {
        client
            .post(endpoint.as_str())
            .unwrap()
            .header("cookie", "session=example")
            .json(&json!({
                "provider_type": "openai",
                "base_url": format!("http://catalog.test:{}",addr.port()),
                "api_key": "example"
            }))
    };
    let response = request().send_without_slow_log().await.unwrap();
    assert_eq!(response.status().as_u16(), 401);
    let invalid = request()
        .bearer_auth("invalid")
        .send_without_slow_log()
        .await
        .unwrap();
    assert_eq!(invalid.status().as_u16(), 401);
    assert!(fixture.queries().is_empty());
    let jwt = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({"sub":"test-user","exp":4102444800_i64}),
        &jsonwebtoken::EncodingKey::from_secret(app.auth.jwt_key.as_bytes()),
    )
    .unwrap();
    let upstream = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert!(reader.read_line(&mut headers).await.unwrap() > 0);
        }
        assert!(!headers.contains(&jwt));
        assert!(!headers.to_ascii_lowercase().contains("cookie:"));
        assert!(headers.contains("authorization: Bearer example\r\n"));
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .await
            .unwrap();
    };
    let call = async {
        let response = request()
            .header("authorization", format!("Bearer {jwt}"))
            .send_without_slow_log()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"success":true,"models":[]})
        );
    };
    tokio::time::timeout(Duration::from_secs(4), async {
        tokio::join!(upstream, call)
    })
    .await
    .unwrap();
    let _ = stop.send(());
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn errors_do_not_reflect_provider_credentials() {
    let key = "sample-value";
    for input in [
        json!({"provider_type":key,"api_key":key}),
        json!({"provider_type":"openai","api_key":key,"base_url":{"address":"bad"}}),
    ] {
        assert!(
            !discover(&client().unwrap(), &input)
                .await
                .to_string()
                .contains(key)
        );
    }
    let detail = body_dict(None, br#"[{"api_key":"sample-value"}]"#)
        .unwrap_err()
        .body_json();
    assert!(!detail.to_string().contains(key));
}

#[test]
fn catalogue_and_headers_have_no_artificial_entry_count_limits() {
    let entries = vec![json!({"id":"m"}); 20_001];
    let data = json!({"data":entries});
    assert_eq!(Provider::OpenAi.project(&data).unwrap().len(), 20_001);
    let mut custom = json!({});
    for i in 0..129 {
        custom[format!("x-provider-{i}")] = json!("demo");
    }
    let (_, headers) = prepare(
        Provider::OpenAi,
        &json!({"api_key":"synthetic","custom_headers":custom}),
    )
    .unwrap();
    assert!(headers.contains_key("x-provider-128"));
}
