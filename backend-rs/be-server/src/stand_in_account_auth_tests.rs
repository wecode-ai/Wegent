use super::*;

#[tokio::test]
async fn personal_assistant_get_accepts_device_key_while_mutations_require_session() {
    use crate::auth::AppAuthenticator;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as SqlValue};

    let valid_key = Arc::new(AtomicBool::new(true));
    let valid_key_flag = Arc::clone(&valid_key);
    let fixture = MysqlRows::start_results(move |sql| {
        if sql.contains("FROM api_keys") {
            let schema = vec![
                ("api_keys_id", SqlValue::I32(0)),
                ("api_keys_user_id", SqlValue::I32(0)),
                ("api_keys_expires_at", SqlValue::Null),
            ];
            let rows = if valid_key_flag.load(Ordering::SeqCst) {
                vec![vec![
                    ("api_keys_id", SqlValue::I32(7)),
                    ("api_keys_user_id", SqlValue::I32(77)),
                    ("api_keys_expires_at", SqlValue::Null),
                ]]
            } else {
                vec![]
            };
            return (schema, rows);
        }
        if sql.contains("FROM users") {
            let user = vec![
                ("users_id", SqlValue::I32(77)),
                ("users_user_name", SqlValue::Text("assistant-owner".into())),
                ("users_password_hash", SqlValue::Text(String::new())),
                ("users_email", SqlValue::Null),
                ("users_git_info", SqlValue::Text("{}".into())),
                ("users_is_active", SqlValue::I8(1)),
                ("users_role", SqlValue::Text("user".into())),
                ("users_auth_source", SqlValue::Text("local".into())),
                ("users_preferences", SqlValue::Text("{}".into())),
                ("users_created_at", SqlValue::DateTime),
                ("users_updated_at", SqlValue::DateTime),
            ];
            return (user.clone(), vec![user]);
        }
        if sql.contains("AS task_permissions") {
            return (
                vec![("task_permissions", SqlValue::Text("{}".into()))],
                vec![],
            );
        }
        if sql.contains("FROM kinds") {
            let schema = vec![
                ("kind", SqlValue::Text(String::new())),
                ("name", SqlValue::Text(String::new())),
                ("document", SqlValue::Text("{}".into())),
            ];
            return (schema, vec![]);
        }
        panic!("unexpected query in personal-assistant auth test: {sql}");
    })
    .await;

    let state = crate::app_test_support::app(fixture.mysql.clone());
    let routes = brz_http_server::handlers!(
        state = state.clone(),
        mysql = state.mysql.clone(),
        attachment_http = state.attachment_http.clone()
    )
    .unwrap();
    let server = crate::http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        routes,
        AppAuthenticator::new(state.authentication_services()),
    )
    .await
    .unwrap();
    let url = format!(
        "http://{}/api/v1/personal-assistant",
        server.local_addr().unwrap()
    );
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serving = tokio::spawn(async move {
        server
            .serve_until(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });

    let client = brz_http::Client::new();
    let device_key = "wg-personal-assistant-device-key";

    // Valid device key succeeds on GET.
    let response = client
        .get(&url)
        .unwrap()
        .bearer_auth(device_key)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"assistant": null})
    );

    let projection = client
        .get(format!("{url}?roleId=%40primary"))
        .unwrap()
        .bearer_auth(device_key)
        .send()
        .await
        .unwrap();
    assert_eq!(projection.status().as_u16(), 200);
    assert_eq!(
        projection.json::<Value>().await.unwrap(),
        json!({"roleId":"@primary","taskPermissions":null})
    );

    let invalid_role = client
        .get(format!("{url}?roleId=bad%20role"))
        .unwrap()
        .bearer_auth(device_key)
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_role.status().as_u16(), 422);

    // Mutations stay strictly on SessionUser and reject device keys with 401.
    let init_body = json!({
        "definitions": [
            {"roleId": "@primary", "name": "Assistant", "prompt": "Help"}
        ]
    });
    let post_response = client
        .post(&url)
        .unwrap()
        .bearer_auth(device_key)
        .json(&init_body)
        .send()
        .await
        .unwrap();
    assert_eq!(post_response.status().as_u16(), 401);
    assert_eq!(
        post_response.json::<Value>().await.unwrap()["detail"],
        "Could not validate credentials"
    );

    let patch_body = json!({
        "stopIntent": {
            "deviceId": "device-1",
            "operation": "mark",
            "requestId": "req-1",
            "expectedRequestId": null
        }
    });
    let patch_response = client
        .request(brz_http::Method::PATCH, &url)
        .unwrap()
        .bearer_auth(device_key)
        .json(&patch_body)
        .send()
        .await
        .unwrap();
    assert_eq!(patch_response.status().as_u16(), 401);
    assert_eq!(
        patch_response.json::<Value>().await.unwrap()["detail"],
        "Could not validate credentials"
    );

    // Invalid device key is rejected on GET with 401.
    valid_key.store(false, Ordering::SeqCst);
    let invalid_get = client
        .get(&url)
        .unwrap()
        .bearer_auth("wg-unknown-device-key")
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_get.status().as_u16(), 401);
    assert_eq!(
        invalid_get.json::<Value>().await.unwrap()["detail"],
        "Invalid or expired API key"
    );

    // Session JWT continues to work on GET.
    let jwt = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({
            "sub": "assistant-owner",
            "exp": chrono::Utc::now().timestamp() + 300,
        }),
        &jsonwebtoken::EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    )
    .unwrap();
    let jwt_get = client
        .get(&url)
        .unwrap()
        .bearer_auth(&jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(jwt_get.status().as_u16(), 200);
    assert_eq!(
        jwt_get.json::<Value>().await.unwrap(),
        json!({"assistant": null})
    );

    let _ = stop.send(());
    serving.await.unwrap();
}
