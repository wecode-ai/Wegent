// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Recheck a private assistant's execution and live account on every request.
use super::*;
use crate::runtime_work::handler::stand_in_role_delegation::owned_role_task;
use crate::task_runtime::mcp::stand_in_connectors::{account_key, CALL, LIST};

impl RuntimeWorkRpcHandler {
    fn current_connector_actor(
        &self,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
    ) -> bool {
        identity.user > 0
            && identity.device == self.device_id
            && command.is_some()
            && self.store.read_loaded_task_with_conversation_bindings(
                &identity.task_id,
                |actor, _, instance| {
                    let origin = &actor.runtime_handle["origin"];
                    let task = super::super::stand_in_conversations::conversation_task_id(
                        identity.user,
                        identity.role.as_deref(),
                    );
                    (task == identity.task_id || instance == Some(task.as_str()))
                        && owned_role_task(actor, identity.user, &self.device_id)
                        && origin["type"] == "stand_in_identity"
                        && origin["conversationScope"].is_null()
                        && origin["standInId"].as_str() == identity.role.as_deref()
                        && !matches!(actor.status.as_str(), "archived" | "cancelled")
                        && actor.runtime_handle["executionRequest"]["runtime_command_id"].as_str()
                            == command
                },
            ) == Some(true)
    }

    pub(super) async fn assistant_connector_operation(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        mut args: Value,
        command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let execution = self
            .active_local_execution_id(&identity.task_id)
            .ok_or_else(denied)?;
        let active = || {
            self.is_local_task_execution_accepting_notifications(&identity.task_id, execution)
                && self.current_connector_actor(identity, command)
        };
        if !active() {
            return Err(denied());
        }
        let mut body = json!({
            "user_id":identity.user,
            "assistant_id":identity.role.as_deref().unwrap_or("@primary"),
        });
        let path = match name {
            LIST => "/assistant-connectors/tools",
            CALL => {
                body["name"] = args["input"]["name"].take();
                body["arguments"] = args["input"]["arguments"].take();
                "/assistant-connectors/call"
            }
            _ => return Err(denied()),
        };
        let connection = self.verified_grant_connection().await?.ok_or_else(denied)?;
        if connection.authenticated_user_id != Some(identity.user)
            || args["account"] != account_key(&connection.backend_url, &connection.auth_token)
            || !active()
        {
            return Err(denied());
        }
        let response = Self::runtime_request_builder(&connection, reqwest::Method::POST, path)?
            .timeout(std::time::Duration::from_secs(75))
            .json(&body)
            .send()
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "cloud_unavailable",
                    "Check the connector outcome before retrying",
                )
            })?;
        let result = Self::read_runtime_response(reqwest::Method::POST, path, response).await?;
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection) || !active() {
            return Err(denied());
        }
        Ok(result)
    }
}

#[cfg(test)]
#[tokio::test]
async fn assistant_connectors_pin_the_private_actor_account_and_execution() {
    use crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device;
    use axum::{
        http::HeaderMap,
        routing::{get, post},
        Json, Router,
    };

    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device");
    let app = Router::new()
        .route("/api/users/me", get(|| async { Json(json!({"id":7})) }))
        .route("/api/devices/runtime-owner", get(|| async { Json(json!({"id":7})) }))
        .route("/api/assistant-connectors/tools", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            assert_eq!(headers["authorization"], "Bearer desktop-session");
            assert_eq!(body, json!({"user_id":7,"assistant_id":"@primary"}));
            Json(json!({"tools":[]}))
        }))
        .route("/api/assistant-connectors/call", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            assert_eq!(headers["authorization"], "Bearer wg-device");
            assert_eq!(body, json!({"user_id":7,"assistant_id":"review","name":"reports__lookup","arguments":{"id":42}}));
            Json(json!({"content":42,"is_error":false}))
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}/api", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (role, token, method) in [
        (None, "desktop-session", LIST),
        (Some("review"), "wg-device", CALL),
    ] {
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: backend.clone(),
            auth_token: token.into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        let task = super::super::stand_in_conversations::conversation_task_id(7, role);
        let origin =
            json!({"type":"stand_in_identity","userId":7,"deviceId":"device","standInId":role});
        let request = serde_json::from_value(json!({"task_id":task,"origin":origin})).unwrap();
        let identity = crate::task_runtime::mcp::stand_in_identity(&request).unwrap();
        handler.store.upsert_task(RuntimeTaskLink {
            local_task_id:task.clone(), runtime:"codex".into(),
            runtime_handle:json!({"origin":origin,"executionRequest":{"user_id":7,"runtime_command_id":"turn"}}),
            ..Default::default()
        });
        let (cancel, _cancelled) = oneshot::channel();
        let (_stopped, receiver) = oneshot::channel();
        let generation = handler.start_local_task_execution(task.clone(), cancel, receiver);
        let input = if method == LIST {
            json!({})
        } else {
            json!({"name":"reports__lookup","arguments":{"id":42}})
        };
        let invoke = |command, key: &str| {
            handler.stand_in_task_operation_from_command(
                identity.clone(),
                method,
                json!({"account":key,"input":input}),
                Some(command),
            )
        };
        let key = account_key(&backend, token);
        let previous = account_key(&backend, "old");
        assert!(invoke("old", &key).await.is_err());
        assert!(invoke("turn", &previous).await.is_err());
        let actual = invoke("turn", &key).await.unwrap();
        assert!(actual["tools"].is_array() || actual["content"] == 42);
        handler.finish_local_task_execution(&task, generation);
        assert!(invoke("turn", &key).await.is_err());
    }
    server.abort();
}
