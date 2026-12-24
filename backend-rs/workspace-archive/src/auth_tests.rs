// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::pin::Pin;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Value};
use wegent_identity::{
    AuthServices, auth::AuthFailure, runtime_model_auth::PersonalModelKeyReader,
    user_reader::PublicUserReader,
};
use wegent_task_store::task_store_default::DefaultTaskStore;

struct UnusedModelKeys;

impl PersonalModelKeyReader for UnusedModelKeys {
    fn owner_id<'a>(
        &'a self,
        _token: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<i32, AuthFailure>> + Send + 'a>> {
        panic!("sandbox callbacks must not authenticate with personal model keys")
    }
}

fn authenticator(mysql: brz_mysql::MysqlService) -> AppAuthenticator {
    let auth = config::AuthConfig {
        jwt_key: "test-key".into(),
        legacy_jwt_keys: vec![],
        algorithm: "HS256".into(),
    };
    AppAuthenticator::new(Arc::new(AuthServices {
        jwt_secret_keys: vec![Arc::from(auth.jwt_key.as_str())],
        jwt_algorithm: auth.algorithm.clone(),
        auth,
        mysql: mysql.clone(),
        admin_password_setup_required_at_startup: None,
        internal_chat: config::InternalChatConfig {
            internal_service_token: Some("archive-test-token".into()),
            max_extracted_text_length: 0,
            attachment_inject_max_chars: 0,
        },
        user_reader: Arc::new(PublicUserReader::new(mysql)),
        runtime_model_keys: Arc::new(UnusedModelKeys),
    }))
}

#[tokio::test]
async fn archive_callbacks_require_internal_service_authentication() {
    let fixture = MysqlRows::start_results(|sql| {
        if sql.contains("FROM subtasks") {
            return (vec![("executor_name", Value::Text(String::new()))], vec![]);
        }
        let row = vec![("id", Value::I64(1)), ("user_id", Value::I64(42))];
        (row.clone(), vec![row])
    })
    .await;
    let router = routes(Arc::new(ArchiveState {
        mysql: fixture.mysql.clone(),
        http: wegent_storage::minio_client::build_client().unwrap(),
        executor_manager: ExecutorManager::new("http://127.0.0.1:1").unwrap(),
        task_store: Arc::new(DefaultTaskStore::new(fixture.mysql.clone())),
    }))
    .unwrap();
    let server = brz_http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        router,
        authenticator(fixture.mysql.clone()),
    )
    .await
    .unwrap();
    let address = server.local_addr().unwrap();
    let task = tokio::spawn(server.serve_until(std::future::pending()));
    // These requests exercise the local auth boundary. Breeze's 400 ms upstream
    // defaults can expire while the shared test runtime is descheduled.
    let deadline = std::time::Duration::from_secs(2);
    let client = brz_http::Client::builder()
        .configure(|builder| builder.no_proxy())
        .connect_timeout(deadline)
        .read_timeout(deadline)
        .timeout(deadline)
        .build()
        .unwrap();
    for action in ["archive-sandbox", "restore-sandbox"] {
        let url = format!("http://{address}/api/internal/workspace-archives/1/{action}");
        // Only authenticated requests should reach executor_name validation.
        for (authorization, expected) in [
            (None, 401),
            (Some("Bearer invalid"), 401),
            (Some("Bearer archive-test-token"), 422),
        ] {
            let mut request = client.post(url.as_str()).unwrap();
            if let Some(value) = authorization {
                request = request.header("authorization", value);
            }
            let response = request.json(&serde_json::json!({})).send().await.unwrap();
            assert_eq!(response.status().as_u16(), expected, "{action}");
        }
    }
    assert!(fixture.queries().is_empty());
    let url = format!("http://{address}/api/internal/workspace-archives/1/archive");
    assert_eq!(
        client
            .post(url.as_str())
            .unwrap()
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        401
    );
    for (token, expected) in [("invalid", 401), ("archive-test-token", 404)] {
        let response = client
            .post(url.as_str())
            .unwrap()
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), expected);
    }
    let queries = fixture.queries();
    assert_eq!(queries.len(), 2);
    assert!(queries[1].contains("t.user_id = ?"));
    assert!(queries[1].contains("s.executor_deleted_at = 0 ORDER BY s.id DESC LIMIT 1"));
    task.abort();
}
