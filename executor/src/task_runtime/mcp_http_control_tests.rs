use super::*;
use crate::{
    protocol::ExecutionRequest, runtime_work::RuntimeWorkRpcHandler,
    workbench_control::ControlContext,
};

#[test]
fn conversation_transport_dispatches_the_current_turn_context() {
    struct CurrentTurn;
    impl crate::workbench_control::ControlService for CurrentTurn {
        fn call<'a>(
            &'a self,
            context: &'a ControlContext,
            operation: &'a str,
            _: Value,
        ) -> futures_util::future::BoxFuture<'a, Result<Value, crate::local::app_ipc::AppIpcError>>
        {
            Box::pin(async move {
                let mut result = json!({"turn":context.request.subtask_id, "owner":context.request.direct_owner_id});
                if operation == "list_connection_event_providers" {
                    result["items"] = json!([]);
                    result["_meta"] = json!({"connectionEventProviderCatalog":{"items":[]}});
                }
                Ok(result)
            })
        }
    }
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let endpoint = ensure_space_mcp_http_endpoint().await.unwrap();
            crate::workbench_control::register("transport-device", std::sync::Arc::new(CurrentTurn));
            let mut request = ExecutionRequest {
                subtask_id: "first-turn".into(),
                direct_owner_id: Some(7),
                extra: serde_json::Map::from_iter([
                    ("runtimeDeviceId".into(), json!("transport-device")),
                    ("runtimeLocalTaskId".into(), json!("transport-task")),
                ]),
                ..Default::default()
            };
            let first = super::super::mcp::control_mcp_client_config(&request).unwrap().unwrap();
            let client = reqwest::Client::new();
            let init = client.post(&first.url).bearer_auth(&endpoint.token)
                .header(CONTEXT_HANDLE_HEADER, &first.headers["X-Wework-Mcp-Context"])
                .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}))
                .send().await.unwrap();
            assert_eq!(init.status(), StatusCode::OK);
            let session = init.headers()[MCP_SESSION_ID_HEADER].to_str().unwrap().to_owned();
            let handle = &first.headers["X-Wework-Mcp-Context"];
            let previous_execution = retain_control_mcp_context(&first).unwrap().unwrap();
            request.subtask_id = "second-turn".into();
            let next = super::super::mcp::control_mcp_client_config(&request).unwrap().unwrap();
            assert_eq!(next, first);
            // The previous turn can finish between registration and the next retain.
            drop(previous_execution);
            let called = client.post(&next.url).bearer_auth(&endpoint.token)
                .header(CONTEXT_HANDLE_HEADER, &next.headers["X-Wework-Mcp-Context"])
                .header(MCP_SESSION_ID_HEADER, &session)
                .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_control_context","arguments":{}}}))
                .send().await.unwrap();
            assert_eq!(called.status(), StatusCode::OK);
            assert_eq!(called.json::<Value>().await.unwrap()["result"]["structuredContent"]["turn"], "second-turn");
            let first_execution = retain_control_mcp_context(&next).unwrap().unwrap();
            let overlapping_execution = retain_control_mcp_context(&next).unwrap().unwrap();
            let registry = {
                let running = running_endpoint().lock().unwrap();
                std::sync::Arc::clone(&running.as_ref().unwrap().contexts)
            };
            let expire_idle_deadline = || {
                registry.lock().unwrap().entries.get_mut(handle).unwrap().expires_at = Instant::now();
            };
            expire_idle_deadline();
            drop(first_execution);
            let list_providers = || {
                client
                    .post(&next.url)
                    .bearer_auth(&endpoint.token)
                    .header(CONTEXT_HANDLE_HEADER, handle)
                    .header(MCP_SESSION_ID_HEADER, &session)
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/call",
                        "params": {"name": "list_connection_event_providers", "arguments": {}},
                    }))
                    .send()
            };
            let active = list_providers().await.unwrap();
            assert_eq!(active.status(), StatusCode::OK);
            let active = active.json::<Value>().await.unwrap();
            assert_eq!(active["result"]["content"], json!([]));
            assert_eq!(
                active["result"]["_meta"]["connectionEventProviderCatalog"],
                json!({"items":[]})
            );
            assert!(active["result"]["structuredContent"].get("_meta").is_none());
            assert_eq!(
                active["result"]["structuredContent"]["turn"],
                "second-turn"
            );

            assert_eq!(active["result"]["structuredContent"]["owner"], 7);
            let turn_end = Instant::now();
            drop(overlapping_execution);
            let idle = list_providers().await.unwrap().json::<Value>().await.unwrap();
            assert_eq!(idle["result"]["structuredContent"]["turn"], "second-turn");
            assert!(idle["result"]["structuredContent"]["owner"].is_null());
            assert!(registry.lock().unwrap().entries[handle].expires_at >= turn_end + CONTEXT_HANDLE_TTL);
            // Preparing a transport alone must not reactivate a finished turn.
            assert_eq!(super::super::mcp::control_mcp_client_config(&request).unwrap().unwrap(), first);
            let prepared = list_providers().await.unwrap().json::<Value>().await.unwrap();
            assert_eq!(prepared["result"]["structuredContent"]["turn"], "second-turn");
            assert!(prepared["result"]["structuredContent"]["owner"].is_null());
            expire_idle_deadline();
            assert_eq!(
                list_providers().await.unwrap().status(),
                StatusCode::UNAUTHORIZED
            );

            request.extra.insert(
                "origin".into(),
                json!({"type":"stand_in_identity","userId":7}),
            );
            assert!(super::super::mcp::control_mcp_client_config(&request)
                .unwrap()
                .is_some());
            request.extra.insert(
                "origin".into(),
                json!({"type":"connection_work","userId":7}),
            );
            let scoped = super::super::mcp::control_mcp_client_config(&request)
                .unwrap()
                .expect("restricted connection_work should mount scoped connection events");
            assert_ne!(scoped.headers["X-Wework-Mcp-Context"], *handle);
            let scoped_init = client
                .post(&scoped.url)
                .bearer_auth(&endpoint.token)
                .header(
                    CONTEXT_HANDLE_HEADER,
                    &scoped.headers["X-Wework-Mcp-Context"],
                )
                .json(&json!({"jsonrpc":"2.0","id":10,"method":"initialize","params":{}}))
                .send()
                .await
                .unwrap();
            assert_eq!(scoped_init.status(), StatusCode::OK);
            let scoped_session = scoped_init.headers()[MCP_SESSION_ID_HEADER]
                .to_str()
                .unwrap()
                .to_owned();
            let scoped_init_body = scoped_init.json::<Value>().await.unwrap();
            assert_eq!(
                scoped_init_body["result"]["instructions"],
                crate::workbench_control::CONNECTION_EVENT_INSTRUCTIONS
            );
            assert!(scoped_init_body["result"]["capabilities"]
                .get("resources")
                .is_none());
            let scoped_tools = client
                .post(&scoped.url)
                .bearer_auth(&endpoint.token)
                .header(
                    CONTEXT_HANDLE_HEADER,
                    &scoped.headers["X-Wework-Mcp-Context"],
                )
                .header(MCP_SESSION_ID_HEADER, &scoped_session)
                .json(&json!({"jsonrpc":"2.0","id":11,"method":"tools/list","params":{}}))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            let names: Vec<&str> = scoped_tools["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|tool| tool["name"].as_str())
                .collect();
            assert_eq!(
                names,
                crate::workbench_control::SCOPED_CONNECTION_EVENT_OPERATIONS
            );
            let scoped_allowed = client
                .post(&scoped.url)
                .bearer_auth(&endpoint.token)
                .header(
                    CONTEXT_HANDLE_HEADER,
                    &scoped.headers["X-Wework-Mcp-Context"],
                )
                .header(MCP_SESSION_ID_HEADER, &scoped_session)
                .json(&json!({
                    "jsonrpc":"2.0","id":12,"method":"tools/call",
                    "params":{"name":"list_connection_event_providers","arguments":{}}
                }))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            assert_eq!(scoped_allowed["result"]["isError"], false);
            let scoped_denied = client
                .post(&scoped.url)
                .bearer_auth(&endpoint.token)
                .header(
                    CONTEXT_HANDLE_HEADER,
                    &scoped.headers["X-Wework-Mcp-Context"],
                )
                .header(MCP_SESSION_ID_HEADER, &scoped_session)
                .json(&json!({
                    "jsonrpc":"2.0","id":13,"method":"tools/call",
                    "params":{"name":"get_control_context","arguments":{}}
                }))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            assert_eq!(scoped_denied["result"]["isError"], true);
            assert!(scoped_denied["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("permission_denied"));
            let scoped_resources = client
                .post(&scoped.url)
                .bearer_auth(&endpoint.token)
                .header(
                    CONTEXT_HANDLE_HEADER,
                    &scoped.headers["X-Wework-Mcp-Context"],
                )
                .header(MCP_SESSION_ID_HEADER, &scoped_session)
                .json(&json!({"jsonrpc":"2.0","id":14,"method":"resources/list","params":{}}))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            assert_eq!(scoped_resources["error"]["code"], -32601);
        });
}

#[test]
fn control_http_binds_every_request_and_delete_to_its_context_and_surface() {
    let _guard = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let old = std::env::var_os("WEGENT_EXECUTOR_HOME");
            std::env::set_var("WEGENT_EXECUTOR_HOME", root.path());
            std::fs::create_dir_all(root.path().join("runtime-work")).unwrap();
            std::fs::write(root.path().join("runtime-work/index.json"), json!({"version":1,"tasks":{"caller":{
                "local_task_id":"caller","workspace_path":"/tmp","title":"caller","runtime":"codex","status":"active",
                "running":false,"continuable":true,"created_at":1,"updated_at":1,"runtime_handle":{},"parent":null
            }},"workspaces":{}}).to_string()).unwrap();
            let _handler = RuntimeWorkRpcHandler::new("http-control-device", "/bin/false");
            let mut request = ExecutionRequest::default();
            request
                .extra
                .insert("runtimeDeviceId".into(), json!("http-control-device"));
            request
                .extra
                .insert("runtimeLocalTaskId".into(), json!("caller"));
            let endpoint = ensure_space_mcp_http_endpoint().await.unwrap();
            let context = SpaceMcpRequestContext::control(ControlContext::from_request(&request).unwrap());
            let first = register_space_mcp_context(context.clone()).unwrap();
            let second = register_space_mcp_context(context).unwrap();
            assert_ne!(first.context_handle, second.context_handle);
            let client = reqwest::Client::new();
            let url = endpoint.url.replace("/mcp", "/control/mcp");
            let init = client
                .post(&url)
                .bearer_auth(&endpoint.token)
                .header(CONTEXT_HANDLE_HEADER, &first.context_handle)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}))
                .send()
                .await
                .unwrap();
            assert_eq!(init.status(), StatusCode::OK);
            let session = init.headers()[MCP_SESSION_ID_HEADER]
                .to_str()
                .unwrap()
                .to_owned();
            assert_eq!(
                init.json::<Value>().await.unwrap()["result"]["serverInfo"]["name"],
                "wework_control"
            );
            let body = json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}});
            for handle in [None, Some(second.context_handle.as_str())] {
                let mut call = client
                    .post(&url)
                    .bearer_auth(&endpoint.token)
                    .header(MCP_SESSION_ID_HEADER, &session)
                    .json(&body);
                if let Some(handle) = handle {
                    call = call.header(CONTEXT_HANDLE_HEADER, handle);
                }
                assert_eq!(
                    call.send().await.unwrap().status(),
                    StatusCode::UNAUTHORIZED
                );
            }
            let tools = client
                .post(&url)
                .bearer_auth(&endpoint.token)
                .header(MCP_SESSION_ID_HEADER, &session)
                .header(CONTEXT_HANDLE_HEADER, &first.context_handle)
                .json(&body)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            let tools = tools["result"]["tools"].as_array().unwrap();
            assert!(tools
                .iter()
                .any(|tool| tool["name"] == "continue_conversation"));
            assert!(!tools
                .iter()
                .any(|tool| tool["name"] == "submit_workflow_plan"));
            let called = client.post(&url).bearer_auth(&endpoint.token).header(MCP_SESSION_ID_HEADER, &session)
                .header(CONTEXT_HANDLE_HEADER, &first.context_handle)
                .json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_control_context","arguments":{}}}))
                .send().await.unwrap().json::<Value>().await.unwrap();
            assert_eq!(
                called["result"]["structuredContent"]["device_id"],
                "http-control-device"
            );
            for path in [
                &endpoint.url,
                &endpoint.url.replace("/mcp", "/notifications/mcp"),
                &endpoint.url.replace("/mcp", "/stand-in/mcp"),
            ] {
                assert_eq!(
                    client
                        .post(path)
                        .bearer_auth(&endpoint.token)
                        .header(MCP_SESSION_ID_HEADER, &session)
                        .header(CONTEXT_HANDLE_HEADER, &first.context_handle)
                        .json(&body)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::FORBIDDEN
                );
                assert_eq!(
                    client
                        .delete(path)
                        .bearer_auth(&endpoint.token)
                        .header(MCP_SESSION_ID_HEADER, &session)
                        .header(CONTEXT_HANDLE_HEADER, &first.context_handle)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
            }
            assert_eq!(
                client
                    .delete(&url)
                    .bearer_auth(&endpoint.token)
                    .header(MCP_SESSION_ID_HEADER, &session)
                    .header(CONTEXT_HANDLE_HEADER, &second.context_handle)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::UNAUTHORIZED
            );
            request.extra.insert(
                "origin".into(),
                json!({"type":"stand_in_identity","userId":7,"deviceId":"http-control-device","askBeforeAct":true}),
            );
            let stand_in = super::super::mcp::stand_in_mcp_client_config(&request)
                .unwrap()
                .unwrap();
            let stand_in_context = &stand_in.headers["X-Wework-Mcp-Context"];
            let init = client
                .post(&stand_in.url)
                .bearer_auth(&endpoint.token)
                .header(CONTEXT_HANDLE_HEADER, stand_in_context)
                .json(&json!({"jsonrpc":"2.0","id":4,"method":"initialize","params":{}}))
                .send()
                .await
                .unwrap();
            assert_eq!(init.status(), StatusCode::OK);
            let stand_in_session = init.headers()[MCP_SESSION_ID_HEADER]
                .to_str()
                .unwrap()
                .to_owned();
            assert_eq!(
                init.json::<Value>().await.unwrap()["result"]["serverInfo"]["name"],
                "wework_stand_in"
            );
            assert_eq!(
                client
                    .delete(&url)
                    .bearer_auth(&endpoint.token)
                    .header(MCP_SESSION_ID_HEADER, &stand_in_session)
                    .header(CONTEXT_HANDLE_HEADER, stand_in_context)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::UNAUTHORIZED
            );
            assert_eq!(
                client
                    .delete(&stand_in.url)
                    .bearer_auth(&endpoint.token)
                    .header(MCP_SESSION_ID_HEADER, &stand_in_session)
                    .header(CONTEXT_HANDLE_HEADER, stand_in_context)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::NO_CONTENT
            );
            {
                let running = running_endpoint().lock().unwrap();
                running
                    .as_ref()
                    .unwrap()
                    .contexts
                    .lock()
                    .unwrap()
                    .entries.get_mut(&first.context_handle)
                    .unwrap()
                    .expires_at = Instant::now();
            }
            assert_eq!(
                client
                    .post(&url)
                    .bearer_auth(&endpoint.token)
                    .header(MCP_SESSION_ID_HEADER, &session)
                    .header(CONTEXT_HANDLE_HEADER, &first.context_handle)
                    .json(&body)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::UNAUTHORIZED
            );
            match old {
                Some(value) => std::env::set_var("WEGENT_EXECUTOR_HOME", value),
                None => std::env::remove_var("WEGENT_EXECUTOR_HOME"),
            }
        });
}
