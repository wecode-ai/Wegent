// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[tokio::test]
async fn materialize_auth_and_native_compile() {
    use crate::auth::AppAuthenticator;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as SqlValue};
    let fixture = MysqlRows::start_results(move |sql| {
        if sql.contains("FROM api_keys") {
            let key = vec![
                ("api_keys_id", SqlValue::I32(7)),
                ("api_keys_user_id", SqlValue::I32(77)),
                ("api_keys_expires_at", SqlValue::Null),
            ];
            return (key.clone(), vec![key]);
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

        if sql.contains("FROM projects") {
            assert!(
                sql.contains("user_id")
                    && sql.contains("is_active")
                    && sql.contains("client_origin")
            );
            return (vec![("id", SqlValue::I64(1))], vec![]);
        }
        if sql.contains("FROM resource_members") || sql.contains("FROM namespace") {
            return (
                vec![("namespace_name", SqlValue::Text(String::new()))],
                vec![],
            );
        }
        if sql.contains("kinds.kind = 'Model'")
            || sql.contains("kinds.kind = 'RuntimeConfig'")
            || sql.contains("kinds.kind = 'ProxyConfig'")
            || sql.contains("kind = 'RuntimeConfig'")
            || sql.contains("kind = 'ProxyConfig'")
        {
            return (vec![("kinds_id", SqlValue::I64(0))], vec![]);
        }
        assert!(sql.contains("FROM kinds"), "unexpected sql: {sql}");
        if sql.contains("kinds.kind = 'Team'") {
            return (vec![("kinds_id", SqlValue::I64(17))], vec![]);
        }
        let device = vec![
            ("kinds_id", SqlValue::I64(42)),
            ("kinds_name", SqlValue::Text("local".into())),
            (
                "kinds_json",
                SqlValue::Text(json!({"spec":{"deviceId":"local","deviceType":"app"}}).to_string()),
            ),
        ];
        (device.clone(), vec![device])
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
        "http://{}/api/runtime-work/materialize",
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

    let mut intent = json!({"schemaVersion":2, "taskId":"existing", "compileOnDevice":true, "newSession":false,
        "workspacePath":"/workspace/", "deviceId":"local", "message":"first line\nrest",
        "modelType":"runtime", "modelId":"native", "modelSelection":{"modelName":"native", "modelType":"runtime","options":{}}});
    let failed = client
        .post(&url)
        .unwrap()
        .bearer_auth("invalid")
        .json(&intent)
        .send()
        .await
        .unwrap();
    assert_eq!(failed.status().as_u16(), 401);
    assert_eq!(
        failed.json::<Value>().await.unwrap()["detail"],
        "Could not validate credentials"
    );
    assert!(fixture.queries().is_empty());
    let malformed = client
        .post(&url)
        .unwrap()
        .bearer_auth("wg-test-device-key")
        .json(&intent)
        .send()
        .await
        .unwrap();
    assert_eq!(malformed.status().as_u16(), 422);
    intent["runtime"] = json!("codex");
    let mut unowned = intent.clone();
    unowned["deviceId"] = json!("unowned");
    let denied = client
        .post(&url)
        .unwrap()
        .bearer_auth("wg-test-device-key")
        .json(&unowned)
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status().as_u16(), 404);
    for (fields, status, detail) in [
        (
            json!({"schemaVersion":3,"compileOnDevice":false,"wegentTeamId":17}),
            422,
            "Wegent Team is not accessible or active",
        ),
        (
            json!({"projectId":1,"deviceWorkspaceId":2}),
            404,
            "Project not found",
        ),
        (
            json!({"origin":{"dispatch_kind":"collaboration_group"}}),
            403,
            "Insufficient permission to execute in this project",
        ),
        (
            json!({"origin":{"type":"stand_in_task"}}),
            403,
            "Insufficient permission to execute in this project",
        ),
        (
            json!({"runtime":"acp","providerInstanceId":"one","modelOptions":{"providerInstanceId":"other"}}),
            400,
            "Conflicting ACP provider instance selections",
        ),
    ] {
        let mut request = intent.clone();
        request
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let rejected = client
            .post(&url)
            .unwrap()
            .bearer_auth("wg-test-device-key")
            .json(&request)
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status().as_u16(), status);
        let rejection = rejected.json::<Value>().await.unwrap();
        assert_eq!(rejection["detail"], detail);
        assert!(rejection.get("payload").is_none());
    }
    let response = client
        .post(&url)
        .unwrap()
        .bearer_auth("wg-test-device-key")
        .json(&intent)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let result = response.json::<Value>().await.unwrap();
    let payload = &result["payload"];
    assert_eq!(payload["title"], "first line");
    assert_eq!(payload["modelSelection"], intent["modelSelection"]);
    let execution = &payload["executionRequest"];
    assert_eq!(execution["task_id"], "existing");
    assert_eq!(execution["new_session"], false);
    assert_eq!(execution["project_workspace_path"], "/workspace");
    assert_eq!(execution["model_config"], json!({}));
    assert!(execution["auth_token"].is_string());
    assert!(execution["skill_identity_token"].is_string());

    let acp_intent = json!({
        "schemaVersion": 2,
        "taskId": "remote-acp",
        "compileOnDevice": false,
        "newSession": true,
        "workspacePath": "/workspace/",
        "deviceId": "local",
        "runtime": "acp",
        "providerInstanceId": "antigravity",
        "message": "hello antigravity",
        "modelType": "runtime",
        "modelId": "acp:[\"antigravity\",\"gemini-4-hydrogen-thinking-high\"]",
        "modelOptions": {
            "providerInstanceId": "antigravity",
            "nativeModelId": "gemini-4-hydrogen-thinking-high",
            "runnerModelProvider": "antigravity"
        },
        "modelSelection": {
            "modelName": "acp:[\"antigravity\",\"gemini-4-hydrogen-thinking-high\"]",
            "modelType": "runtime",
            "options": {
                "providerInstanceId": "antigravity",
                "nativeModelId": "gemini-4-hydrogen-thinking-high",
                "runnerModelProvider": "antigravity"
            }
        }
    });
    let acp_response = client
        .post(&url)
        .unwrap()
        .bearer_auth("wg-test-device-key")
        .json(&acp_intent)
        .send()
        .await
        .unwrap();
    assert_eq!(acp_response.status().as_u16(), 200);
    let acp_result = acp_response.json::<Value>().await.unwrap();
    assert_eq!(
        acp_result["payload"]["executionRequest"]["model_config"],
        json!({
            "model_id": "gemini-4-hydrogen-thinking-high",
            "model_provider": "antigravity"
        })
    );

    let mut bad_acp_runner = acp_intent;
    bad_acp_runner["modelOptions"]["runnerModelProvider"] = json!("other");
    let bad_acp_response = client
        .post(&url)
        .unwrap()
        .bearer_auth("wg-test-device-key")
        .json(&bad_acp_runner)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_acp_response.status().as_u16(), 400);
    assert_eq!(
        bad_acp_response.json::<Value>().await.unwrap()["detail"],
        "ACP model does not belong to the selected instance"
    );

    let codex_native_intent = json!({
        "schemaVersion": 2,
        "taskId": "remote-codex",
        "compileOnDevice": false,
        "newSession": true,
        "workspacePath": "/workspace/",
        "deviceId": "local",
        "runtime": "codex",
        "message": "hello codex",
        "modelType": "runtime",
        "modelId": "gpt-6.3-astra",
        "modelOptions": {
            "codexProviderId": "openai",
            "reasoning": "xhigh"
        },
        "modelSelection": {
            "modelName": "gpt-6.3-astra",
            "modelType": "runtime",
            "options": {
                "codexProviderId": "openai",
                "reasoning": "xhigh"
            }
        }
    });
    let codex_native_response = client
        .post(&url)
        .unwrap()
        .bearer_auth("wg-test-device-key")
        .json(&codex_native_intent)
        .send()
        .await
        .unwrap();
    assert_eq!(codex_native_response.status().as_u16(), 200);
    let codex_native_result = codex_native_response.json::<Value>().await.unwrap();
    let codex_execution = &codex_native_result["payload"]["executionRequest"];
    assert_eq!(codex_execution["model_config"]["model_id"], "gpt-6.3-astra");
    assert_eq!(codex_execution["model_config"]["model_provider"], "openai");
    assert_eq!(
        codex_execution["model_config"]["protocol"],
        "openai-responses"
    );
    assert_eq!(
        codex_execution["model_config"]["reasoning"]["effort"],
        "xhigh"
    );
    assert_eq!(codex_execution["reasoning_config"]["effort"], "xhigh");
    assert!(codex_execution["model_config"]["runtime_config"]["codex"].is_object());

    drop(client);
    stop.send(()).unwrap();
    serving.await.unwrap();
}

#[test]
fn native_codex_models_are_not_cloud_identities() {
    let mut direct: Intent = serde_json::from_value(json!({
        "schemaVersion": 2,
        "runtime": "codex",
        "deviceId": "local",
        "workspacePath": "/work",
        "modelType": "runtime",
        "modelId": "gpt-6.3-astra",
        "message": "hello"
    }))
    .unwrap();
    assert_eq!(direct.native_codex_model(), Some("gpt-6.3-astra"));
    direct.model_type = Some("public".into());
    assert_eq!(direct.native_codex_model(), None);
    assert!(direct.cloud_model().is_err());

    let mut team: Intent = serde_json::from_value(json!({
        "schemaVersion": 3,
        "runtime": "codex",
        "wegentTeamId": 17,
        "deviceId": "local",
        "workspacePath": "/work",
        "modelType": "runtime",
        "modelId": "native",
        "message": "hello"
    }))
    .unwrap();
    assert_eq!(team.native_codex_model(), Some("native"));
    team.model_type = Some("public".into());
    assert_eq!(team.native_codex_model(), None);
    assert!(team.cloud_model().is_err());
}

#[test]
fn desktop_hints_do_not_grant_a_team_or_override_workspace_validation() {
    let mut input = json!({
        "schemaVersion":2, "message":"hello", "runtime":"codex", "deviceId":"device",
        "teamId":17, "standaloneChatWorkspace":true, "workspaceKind":"chat"
    });
    let request: Intent = serde_json::from_value(input.clone()).unwrap();
    request.validate().unwrap();
    assert_eq!(request.wegent_team_id, None);
    input["wegentTeamId"] = json!(17);
    assert!(
        serde_json::from_value::<Intent>(input)
            .unwrap()
            .validate()
            .is_err()
    );
}

#[test]
fn project_space_owns_the_execution_scope_and_replaces_stale_issue_aliases() {
    let mut intent: Intent = serde_json::from_value(json!({
        "runtime":"codex", "message":"hello", "deviceId":"device",
        "projectSpace":{"spaceId":"42","itemId":"ABC-7","store":"backend"},
        "origin":{"type":"issue_dispatch","cloud_project_id":"21","loop_item_id":"OLD-1"}
    }))
    .unwrap();
    intent.normalize_project_space();
    assert_eq!(intent.cloud_project_id.as_deref(), Some("42"));
    assert_eq!(
        json!(intent.origin),
        json!({
            "type":"issue_dispatch","projectStore":"backend","cloudProjectId":"42","loopItemId":"ABC-7"
        })
    );
}
