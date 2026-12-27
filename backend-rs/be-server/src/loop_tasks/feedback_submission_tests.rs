// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Real Rust HTTP router and disposable MySQL, with loopback GitLab and S3 protocol doubles.
use super::*;
use tokio::net::{TcpListener, TcpStream};

async fn read_request(socket: &mut TcpStream) -> (String, Vec<u8>) {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let mut input = BufReader::new(socket);
    let mut first = String::new();
    input.read_line(&mut first).await.unwrap();
    let mut len = 0;
    loop {
        let mut line = String::new();
        assert!(input.read_line(&mut line).await.unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            len = value.trim().parse().unwrap();
        }
    }
    let mut bytes = vec![0; len];
    input.read_exact(&mut bytes).await.unwrap();
    (first, bytes)
}

async fn provider(listener: TcpListener) {
    let mut issue = issue("gitlab", 41);
    let mut creates = 0;
    let mut searches = 0;
    let mut legacy_checks = 0;
    let mut uploads = 0;
    let mut puts = 0;
    while let Ok((mut socket, _)) = listener.accept().await {
        let item_path = format!("/issues/{}", issue["iid"]);
        let (line, body) = read_request(&mut socket).await;
        let mut parts = line.split_whitespace();
        let method = parts.next().unwrap();
        let path = parts.next().unwrap();
        let (status, data) = match method {
            "POST" if path.ends_with("/issues") => {
                creates += 1;
                let req: Value = serde_json::from_slice(&body).unwrap();
                let expected_report = match creates {
                    1 => "WF-test",
                    2 => "WF-signed",
                    _ => panic!("duplicate GitLab Issue"),
                };
                assert_eq!(
                    req["description"],
                    format!("Feedback report: {expected_report}")
                );
                issue["iid"] = json!(40 + creates);
                issue["title"] = req["title"].clone();
                issue["labels"] = json!(
                    req["labels"]
                        .as_str()
                        .unwrap()
                        .split(',')
                        .collect::<Vec<_>>()
                );
                issue["description"] = req["description"].clone();
                // Simulate losing the response after GitLab persisted the Issue.
                if creates == 1 {
                    (503, Value::Null)
                } else {
                    (201, issue.clone())
                }
            }
            "GET" if path.contains("search=WF-signed") => {
                legacy_checks += 1;
                match legacy_checks {
                    1 => (503, Value::Null),
                    2 => (200, json!([])),
                    _ => panic!("unexpected legacy search"),
                }
            }
            "GET" if path.contains("/issues?") => {
                assert!(path.contains("search=WF-test"));
                searches += 1;
                // Search indexing may lag behind the provider commit.
                if searches == 1 {
                    // Quoted text from an unrelated report is not a receipt.
                    let mut other = issue.clone();
                    other["description"] =
                        json!("Feedback report: WF-test\n\nFeedback report: WF-another");
                    (200, json!([other]))
                } else {
                    (200, json!([issue]))
                }
            }
            "GET" if path.ends_with(&item_path) => (200, issue.clone()),
            "POST" if path.ends_with("/uploads") => {
                uploads += 1;
                assert!(String::from_utf8(body).unwrap().contains("diagnostics"));
                let report = if creates == 1 { "WF-test" } else { "WF-signed" };
                (
                    201,
                    json!({"markdown":format!("[wework-feedback-{report}.zip](/uploads/bundle.zip)"),"full_path":"/org/uploads/bundle.zip"}),
                )
            }
            "PUT" if path.ends_with(&item_path) => {
                let req: Value = serde_json::from_slice(&body).unwrap();
                if let Some(labels) = req["labels"].as_str() {
                    issue["labels"] = json!(labels.split(',').collect::<Vec<_>>());
                }
                // First PUT acknowledges the request without publishing the link.
                if uploads > 1 && req["description"].is_string() {
                    issue["description"] = req["description"].clone();
                }
                (200, issue.clone())
            }
            "HEAD" => (200, Value::Null),
            "PUT" => {
                assert_eq!(body, b"diagnostics");
                puts += 1;
                (if puts == 1 { 503 } else { 200 }, Value::Null)
            }
            _ => panic!("unexpected request {line}"),
        };
        let body = if data.is_null() {
            String::new()
        } else {
            data.to_string()
        };
        socket.write_all(format!("HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
    }
}

async fn start(mysql: &MysqlService, public: bool) -> (String, tokio::task::JoinHandle<()>) {
    let mut state = crate::app_test_support::app(mysql.clone());
    Arc::get_mut(&mut state).unwrap().public_feedback_channel = public;
    let app = crate::Application::build(state.clone()).await.unwrap();
    let server = crate::http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        Arc::new(app.routes),
        crate::auth::AppAuthenticator::new(state.authentication_services()),
    )
    .await
    .unwrap();
    let url = format!("http://{}/api/v1/feedback", server.local_addr().unwrap());
    (
        url,
        tokio::spawn(async move { server.serve_until(std::future::pending()).await.unwrap() }),
    )
}

async fn post(url: &str, report: &str, file: bool, expected: u16) -> Value {
    request(url, report, file, expected, None).await
}

async fn request(url: &str, report: &str, file: bool, expected: u16, actor: Option<i32>) -> Value {
    let mut body = String::new();
    for (key, value) in [
        ("report_id", report),
        ("title", "Feedback"),
        ("expected_project_id", "1001"),
        ("receipt_token", &"a".repeat(64)),
    ] {
        if key == "title" && url.ends_with("?preview=true")
            || key == "receipt_token" && report == "WF-signed"
        {
            continue;
        }
        body.push_str(&format!(
            "--boundary\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n"
        ));
    }
    if file {
        body.push_str("--boundary\r\nContent-Disposition: form-data; name=\"bundle\"; filename=\"test.zip\"\r\nContent-Type: application/zip\r\n\r\ndiagnostics\r\n");
    }
    body.push_str("--boundary--\r\n");
    let mut request = brz_http::Client::new().post(url).unwrap();
    if let Some(actor) = actor {
        let token=jsonwebtoken::encode(&jsonwebtoken::Header::default(),
            &json!({"sub":format!("assignment-e2e-{actor}"),"exp":chrono::Utc::now().timestamp()+300}),
            &jsonwebtoken::EncodingKey::from_secret(b"attachment-contract-test-key")).unwrap();
        request = request.bearer_auth(&token);
    }
    let response = request
        .header("content-type", "multipart/form-data; boundary=boundary")
        .body(body.into_bytes())
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let result = response.json::<Value>().await.unwrap();
    assert_eq!(status, expected, "{result}");
    result
}

async fn count(db: &MysqlService, kind: &str) -> i64 {
    let (n,): (i64,) = db
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type=?",
            (kind,),
        )
        .await
        .unwrap();
    n
}

async fn assert_runs(db: &MysqlService, expected: i64, issue: &str) {
    let mut check = tokio::time::interval(std::time::Duration::from_millis(25));
    let mut runs = Vec::<(String, String)>::new();
    let finished = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            check.tick().await;
            runs=db.fetch_all("SELECT COALESCE(task_id,''),status FROM loop_items WHERE resource_type='automation_run'",()).await.unwrap();
            if runs.iter().any(|(id,status)| (id==issue && status=="succeeded") || status=="failed") {
                break;
            }
        }
    }).await;
    assert!(finished.is_ok(), "dispatch timed out for {issue}: {runs:?}");
    assert_eq!(runs.len() as i64, expected, "{runs:?}");
    assert!(
        runs.iter().all(|(_, status)| status == "succeeded"),
        "{runs:?}"
    );
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL"]
async fn attachment_precedes_automation_and_replays_do_not_dispatch() {
    // Scope the process-wide S3 and feedback settings to this test.
    let Ok(base) = std::env::var("WEGENT_FEEDBACK_TEST_SERVER") else {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(provider(listener));
        let status = tokio::task::spawn_blocking(move || {
            std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--ignored",
                    "--nocapture",
                    "attachment_precedes_automation_and_replays_do_not_dispatch",
                ])
                .env("WEGENT_FEEDBACK_TEST_SERVER", &base)
                .env("ATTACHMENT_S3_ENDPOINT", &base)
                .env("ATTACHMENT_S3_ACCESS_KEY", "fixture")
                .env("ATTACHMENT_S3_SECRET_KEY", "fixture")
                .env("WEWORK_FEEDBACK_PROJECT_ID", "1001")
                .env("WEGENT_RS_PYTHON_FALLBACK_ENABLED", "false")
                .status()
                .unwrap()
        })
        .await
        .unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(status.success());
        return;
    };
    assert!(base.starts_with("http://127.0.0.1:"));
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let redis = brz_redis::RedisService::single(address.to_string())
        .await
        .unwrap();
    let key = crate::wework_auth_tokens::uuid4_hex().unwrap();
    for expected in [true, false] {
        use crate::responses::rate_limit::{RateLimit, hit};
        assert_eq!(
            hit(
                Some(&redis),
                RateLimit::per_minute(1),
                &key,
                "/api/v1/feedback"
            )
            .await,
            expected
        );
    }
    let fixture = Fixture::new("gitlab", &base).await;
    let db = &fixture.mysql;
    // The native scheduler's claim uses this index from the production schema.
    db.execute(
        "CREATE INDEX idx_loop_items_project_path ON loop_items (cloud_project_id,path)",
        (),
    )
    .await
    .unwrap();
    db.execute(crate::app_test_support::PROJECT_CHAT_MESSAGES_DDL, ())
        .await
        .unwrap();
    db.execute(crate::app_test_support::WEWORK_NOTIFICATIONS_DDL, ())
        .await
        .unwrap();
    db.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,source,status,metadata,created_by_user_id,description,created_at,updated_at)
        VALUES ('hook','incoming_hook','1001','wework','active',JSON_OBJECT(),7,'',NOW(),NOW()),
        ('rule','automation_rule','1001','wework','enabled',?,7,'',NOW(),NOW())",
        (Json(json!({"trigger_type":"event","event_type":"task.created","event_config":{"subscription_id":"hook","execution_target":"existing_issue"},"dispatch_target":{"kind":"human","id":"7"}})),)).await.unwrap();
    let (signed_url, server) = start(db, false).await;
    post(&signed_url, "WF-test", false, 401).await;
    assert_eq!(
        request(
            &format!("{signed_url}?preview=true"),
            "WF-test",
            false,
            200,
            Some(7)
        )
        .await["project_id"],
        "1001"
    );
    let signed_server = server;
    let (url, server) = start(db, true).await;
    let preview = format!("{url}?preview=true");
    let invalid = brz_http::Client::new()
        .post(&preview)
        .unwrap()
        .bearer_auth("invalid")
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status().as_u16(), 401);
    post(&url, "bad/report", true, 422).await;
    assert_eq!(count(db, "feedback_receipt").await, 0);
    assert_eq!(
        post(&preview, "WF-test", false, 200).await["state"],
        "configured"
    );
    post(&url, "WF-test", true, 502).await;
    assert_eq!(count(db, "incoming_event").await, 0);
    let untrusted = brz_http::Client::new();
    for (route, status) in [(&preview, 200), (&url, 409)] {
        let response = untrusted
            .post(route)
            .unwrap()
            .header("content-type", "application/x-www-form-urlencoded")
            .body(
                format!(
                    "report_id=WF-test&expected_project_id=1001&title=test&receipt_token={}",
                    "b".repeat(64)
                )
                .into_bytes(),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), status);
        assert!(
            response
                .json::<Value>()
                .await
                .unwrap()
                .get("item_id")
                .is_none()
        );
    }
    // The desktop checks the receipt without sending the ZIP or title.
    assert!(
        post(&preview, "WF-test", false, 200)
            .await
            .get("item_id")
            .is_none()
    );
    let recovered = post(&preview, "WF-test", false, 200).await;
    assert_eq!(recovered["item_id"], "EXT-41");
    assert_eq!(recovered["attached"], false);
    assert_eq!(count(db, "incoming_event").await, 0);
    // No link, then failed S3 mirror. Neither attempt may dispatch.
    for _ in 0..2 {
        let result = post(&url, "WF-test", true, 201).await;
        assert_eq!(result["attachment_error"], "failed", "{result}");
        assert_eq!(result["item_id"], "EXT-41");
        assert_eq!(result["duplicate"], true);
        assert_eq!(
            post(&preview, "WF-test", false, 200).await["attached"],
            false
        );
        assert_eq!(count(db, "incoming_event").await, 0);
    }
    assert_eq!(
        post(&url, "WF-test", false, 201).await["attachment_error"],
        "failed"
    );
    assert_eq!(count(db, "incoming_event").await, 0);
    for _ in 0..2 {
        let result = post(&url, "WF-test", true, 201).await;
        assert_eq!(
            result,
            json!({"duplicate":true,"project_id":"1001","item_id":"EXT-41","report_id":"WF-test"})
        );
        assert_eq!(
            post(&preview, "WF-test", false, 200).await["attached"],
            true
        );
        assert_eq!(count(db, "incoming_event").await, 1);
    }
    assert_eq!(count(db, "feedback_receipt").await, 1);
    assert_runs(db, 1, "EXT-41").await;
    // A failed legacy lookup precedes the first POST. Retrying must still
    // create the Issue once, even for clients without a receipt token.
    request(&signed_url, "WF-signed", true, 502, Some(7)).await;
    assert_eq!(count(db, "incoming_event").await, 1);
    for duplicate in [false, true] {
        let response = request(&signed_url, "WF-signed", true, 201, Some(7)).await;
        assert_eq!(response["item_id"], "EXT-42");
        assert_eq!(response["duplicate"], duplicate);
        assert!(response.get("attachment_error").is_none());
        assert_runs(db, 2, "EXT-42").await;
        assert_eq!(count(db, "incoming_event").await, 2);
    }
    // Same event selection on the native board. Concurrent text submissions
    // must agree on one issue and only one can dispatch.
    db.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.event_config', JSON_OBJECT('execution_target','existing_issue','tags',JSON_ARRAY('feedback'))) WHERE id='rule'",()).await.unwrap();
    db.execute("UPDATE loop_items SET project_key='TEST',next_item_number=1,metadata=JSON_OBJECT('task_provider','local') WHERE id='1001'",()).await.unwrap();
    let (one, two) = tokio::join!(
        post(&url, "WF-native", false, 201),
        post(&url, "WF-native", false, 201)
    );
    assert_eq!(one["item_id"], "TEST-1");
    assert_eq!(one["item_id"], two["item_id"]);
    assert_ne!(one["duplicate"], two["duplicate"]);
    assert_eq!(count(db, "incoming_event").await, 3);
    assert_runs(db, 3, "TEST-1").await;
    for _ in 0..2 {
        assert_eq!(post(&url, "WF-zip", true, 201).await["item_id"], "TEST-2");
        assert_eq!(count(db, "attachment").await, 1);
        assert_eq!(count(db, "incoming_event").await, 4);
        assert_runs(db, 4, "TEST-2").await;
    }
    // A reporter grant does not turn a Viewer into a project dispatcher.
    request(&signed_url, "WF-viewer", false, 403, Some(8)).await;
    db.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.feedback_reporters',JSON_OBJECT('mode','selected','user_ids',JSON_ARRAY(8))) WHERE id='1001'",()).await.unwrap();
    let viewer = request(&signed_url, "WF-viewer", false, 201, Some(8)).await;
    assert_eq!(viewer["item_id"], "TEST-3");
    let (owner,assigned):(i32,i32)=db.fetch_one("SELECT created_by_user_id,COALESCE(assignee_user_id,0) FROM loop_items WHERE id='TEST-3'",()).await.unwrap();
    assert_eq!((owner, assigned), (8, 0));
    assert_eq!(count(db, "incoming_event").await, 4);
    assert_eq!(count(db, "automation_run").await, 4);
    signed_server.abort();
    server.abort();
    fixture.close().await;
}
