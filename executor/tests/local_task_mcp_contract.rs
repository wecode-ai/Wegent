// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Command, Stdio},
};

use axum::{
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::json;
use serde_json::Value;

#[path = "local_task_mcp_contract/parent_issue.rs"]
mod parent_issue;

#[path = "local_task_mcp_contract/hosted_command_stdio.rs"]
mod hosted_command_stdio;

fn context_grant(space_id: &str, item_id: Option<&str>) -> String {
    context_grant_expiring_at(space_id, item_id, 4_102_444_800)
}

fn context_grant_expiring_at(
    space_id: &str,
    item_id: Option<&str>,
    expires_at_unix: i64,
) -> String {
    STANDARD.encode(
        serde_json::to_vec(&json!({
            "version": 1,
            "task_id": "contract-test",
            "space_id": space_id,
            "item_id": item_id,
            "dispatch_id": null,
            "automation_run_id": null,
            "role": null,
            "categories": [],
            "expires_at_unix": expires_at_unix
        }))
        .unwrap(),
    )
}

#[test]
fn accepted_context_grant_remains_valid_for_the_mcp_session() {
    let executor_home = tempfile::tempdir().unwrap();
    let expires_at_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
        + 1;
    let mut child = Command::new(env!("CARGO_BIN_EXE_wegent-executor"))
        .arg("space-mcp-server")
        .env("WEGENT_EXECUTOR_HOME", executor_home.path())
        .env(
            "WEWORK_SPACE_CONTEXT_GRANT",
            context_grant_expiring_at("space-1", Some("ISSUE-1"), expires_at_unix),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"initialize","params":{{}}}}"#
    )
    .unwrap();
    stdin.flush().unwrap();
    let mut initialize_response = String::new();
    stdout.read_line(&mut initialize_response).unwrap();
    assert!(!initialize_response.is_empty());
    std::thread::sleep(std::time::Duration::from_secs(2));
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{{}}}}"#
    )
    .unwrap();
    drop(stdin);

    let mut context_response = String::new();
    stdout.read_line(&mut context_response).unwrap();
    let output = child.wait().unwrap();
    assert!(output.success(), "space-mcp-server exited with {output}");
    let response = serde_json::from_str::<Value>(&context_response).unwrap();
    let tools = response
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .unwrap();

    assert!(tools
        .iter()
        .any(|tool| tool["name"] == "get_current_context"));
}

#[test]
fn space_mcp_runs_over_stdio_without_listening_on_a_port() {
    let executor_home = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_wegent-executor"))
        .arg("space-mcp-server")
        .env("WEGENT_EXECUTOR_HOME", executor_home.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let mut stdin = child.stdin.take().unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"initialize","params":{{}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{{}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{{"name":"create_space","arguments":{{"name":"Feedback space","project_key":"FB"}}}}}}"#
    )
    .unwrap();
    drop(stdin);

    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let responses = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();

    assert_eq!(
        responses[0].pointer("/result/serverInfo/name"),
        Some(&Value::String("wework_space".to_owned()))
    );
    let tools = responses[1]
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .unwrap();
    assert!(tools.iter().any(|tool| tool["name"] == "list_spaces"));
    assert!(tools.iter().any(|tool| tool["name"] == "update_space"));
    assert!(tools.iter().any(|tool| tool["name"] == "create_board_item"));
    assert!(tools.iter().any(|tool| tool["name"] == "update_board_item"));
    assert!(tools
        .iter()
        .any(|tool| tool["name"] == "add_board_item_comment"));
    assert!(tools
        .iter()
        .any(|tool| tool["name"] == "list_item_attachments"));
    assert!(tools
        .iter()
        .any(|tool| tool["name"] == "upload_item_attachment"));
    assert!(tools
        .iter()
        .any(|tool| tool["name"] == "read_item_attachment"));
    assert!(tools
        .iter()
        .any(|tool| tool["name"] == "delete_item_attachment"));
    assert!(executor_home.path().join("data/tasks.sqlite").is_file());
    let project = responses[2]
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .and_then(|value| serde_json::from_str::<Value>(value).ok())
        .unwrap_or_else(|| panic!("unexpected create_space response: {}", responses[2]));
    assert_eq!(project["metadata"]["task_provider"], "local");

    let connection =
        rusqlite::Connection::open(executor_home.path().join("data/tasks.sqlite")).unwrap();
    let metadata: String = connection
        .query_row(
            "SELECT metadata FROM loop_items WHERE resource_type = 'project' AND id = ?1",
            [project["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert!(metadata.contains("\"task_provider\":\"local\""));
}

#[test]
fn list_spaces_remains_available_locally_without_backend_connection() {
    let executor_home = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_wegent-executor"))
        .arg("space-mcp-server")
        .env("WEGENT_EXECUTOR_HOME", executor_home.path())
        .env("WEGENT_APP_IPC_DEVICE_ID", "contract-device")
        .env_remove("WEWORK_SPACE_BACKEND_URL")
        .env_remove("WEWORK_SPACE_AUTH_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"list_spaces","arguments":{{}}}}}}"#
    )
    .unwrap();

    let output = child.wait_with_output().unwrap();
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    let text = response["result"]["content"][0]["text"].as_str().unwrap();

    assert_eq!(response["result"]["isError"], false);
    let page = serde_json::from_str::<Value>(text).unwrap();
    assert_eq!(page.get("next_cursor"), Some(&Value::Null));
    assert_eq!(page["matched_total"], 1);
    assert_eq!(page["coverage"]["complete"], true);
    let projects = &page["items"];
    assert_eq!(projects.as_array().unwrap().len(), 1);
    assert_eq!(projects[0]["id"], "default-work-items");
    assert_eq!(projects[0]["name"], "我的任务");
    assert_eq!(projects[0]["space"]["project_store"], "local");
    assert_eq!(projects[0]["space"]["space_id"], "default-work-items");
    assert_eq!(projects[0]["space"]["device_id"], "contract-device");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn list_spaces_merges_cloud_and_local_projects_for_the_signed_in_user() {
    async fn list_spaces(headers: HeaderMap) -> Json<Value> {
        assert_eq!(
            headers.get("authorization").unwrap(),
            "Bearer backend-token"
        );
        Json(json!({"items": [{"id": 9001, "name": "Cloud project"}]}))
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route("/api/v1/cloud-projects", get(list_spaces)),
        )
        .await
        .unwrap();
    });
    let executor_home = tempfile::tempdir().unwrap();

    let mut local_child = Command::new(env!("CARGO_BIN_EXE_wegent-executor"))
        .arg("space-mcp-server")
        .env("WEGENT_EXECUTOR_HOME", executor_home.path())
        .env_remove("WEWORK_SPACE_BACKEND_URL")
        .env_remove("WEWORK_SPACE_AUTH_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    writeln!(
        local_child.stdin.take().unwrap(),
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"create_space","arguments":{{"name":"Local project"}}}}}}"#
    )
    .unwrap();
    assert!(local_child.wait_with_output().unwrap().status.success());

    let mut child = Command::new(env!("CARGO_BIN_EXE_wegent-executor"))
        .arg("space-mcp-server")
        .env("WEGENT_EXECUTOR_HOME", executor_home.path())
        .env("WEWORK_SPACE_BACKEND_URL", format!("http://{address}"))
        .env("WEWORK_SPACE_AUTH_TOKEN", "backend-token")
        .env_remove("WEWORK_SPACE_CONTEXT_GRANT")
        .env("WEGENT_APP_IPC_DEVICE_ID", "contract-device")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"list_spaces","arguments":{{}}}}}}"#
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    let page: Value =
        serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap();

    assert_eq!(response["result"]["isError"], false);
    assert_eq!(page.get("next_cursor"), Some(&Value::Null));
    assert_eq!(page["matched_total"], 3);
    assert_eq!(page["coverage"]["complete"], true);
    let projects = &page["items"];
    assert_eq!(projects.as_array().unwrap().len(), 3);
    assert!(projects
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == 9001));
    assert!(projects
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["name"] == "Local project"));
    assert!(projects
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == "default-work-items" && item["name"] == "我的任务"));
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn space_mcp_routes_board_operations_through_backend() {
    fn assert_auth(headers: &HeaderMap) {
        assert_eq!(
            headers.get("authorization").unwrap(),
            "Bearer backend-token"
        );
    }

    async fn list_spaces(headers: HeaderMap) -> Json<Value> {
        assert_auth(&headers);
        Json(json!({"items": [{"id": 9001, "name": "Cloud GitLab"}]}))
    }

    async fn list_board_items(headers: HeaderMap) -> Json<Value> {
        assert_auth(&headers);
        Json(json!({"items": [{"id": "GL-11", "title": "Existing"}]}))
    }

    async fn get_board_item(headers: HeaderMap) -> Json<Value> {
        assert_auth(&headers);
        Json(json!({"id": "GL-11", "title": "Existing"}))
    }

    async fn list_other_board_items(headers: HeaderMap) -> Json<Value> {
        assert_auth(&headers);
        Json(json!({"items": [{
            "id": "OTHER-21", "cloud_project_id": 9002, "title": "Other project Issue"
        }]}))
    }

    async fn deny_board_access(headers: HeaderMap) -> (StatusCode, Json<Value>) {
        assert_auth(&headers);
        (
            StatusCode::FORBIDDEN,
            Json(json!({"detail": "Project access denied"})),
        )
    }

    async fn create_board_item(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
        assert_auth(&headers);
        assert_eq!(body["title"], "Created through MCP");
        Json(json!({"id": "GL-12", "title": body["title"]}))
    }

    async fn update_board_item(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
        assert_auth(&headers);
        assert_eq!(body["title"], "Updated through MCP");
        Json(json!({"id": "GL-11", "title": body["title"]}))
    }

    async fn add_comment(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
        assert_auth(&headers);
        assert_eq!(body["body"], "MCP comment");
        Json(json!({"id": "comment-1", "body": body["body"]}))
    }

    async fn list_attachments(headers: HeaderMap) -> Json<Value> {
        assert_auth(&headers);
        Json(json!([{
            "id": "attachment-1",
            "display_name": "feedback.zip",
            "size_bytes": 10
        }]))
    }

    async fn read_attachment(headers: HeaderMap) -> Vec<u8> {
        assert_auth(&headers);
        b"diagnostic".to_vec()
    }

    async fn reorder_board_items(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
        assert_auth(&headers);
        assert_eq!(body["status"], "in_progress");
        Json(json!({"items": [{"id": "GL-11", "status": "in_progress"}]}))
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/api/v1/cloud-projects", get(list_spaces))
                .route(
                    "/api/v1/cloud-projects/9001/loop-items",
                    get(list_board_items).post(create_board_item),
                )
                .route(
                    "/api/v1/cloud-projects/9002/loop-items",
                    get(list_other_board_items),
                )
                .route(
                    "/api/v1/cloud-projects/9003/loop-items",
                    get(deny_board_access),
                )
                .route(
                    "/api/v1/cloud-projects/9001/loop-items/reorder",
                    post(reorder_board_items),
                )
                .route(
                    "/api/v1/loop-items/GL-11",
                    get(get_board_item).patch(update_board_item),
                )
                .route(
                    "/api/v1/cloud-projects/9001/loop-items/GL-11/activity-comments",
                    post(add_comment),
                )
                .route(
                    "/api/v1/loop-items/GL-11/attachments",
                    get(list_attachments),
                )
                .route(
                    "/api/v1/loop-item-attachments/attachment-1/content",
                    get(read_attachment),
                ),
        )
        .await
        .unwrap();
    });
    let executor_home = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_wegent-executor"))
        .arg("space-mcp-server")
        .env("WEGENT_EXECUTOR_HOME", executor_home.path())
        .env("WEWORK_SPACE_CONTEXT_GRANT", context_grant("9001", None))
        .env("WEWORK_SPACE_BACKEND_URL", format!("http://{address}"))
        .env("WEWORK_SPACE_AUTH_TOKEN", "backend-token")
        .env("WEGENT_APP_IPC_DEVICE_ID", "contract-device")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let stdout_reader = std::thread::spawn(move || {
        let mut output = Vec::new();
        stdout.read_to_end(&mut output).unwrap();
        output
    });
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"list_spaces","arguments":{{}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "list_item_attachments",
                "arguments": {"space_id": "9001", "item_id": "GL-11"}
            }
        })
    )
    .unwrap();
    let attachment_path = executor_home.path().join("feedback.zip");
    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "read_item_attachment",
                "arguments": {
                    "space_id": "9001",
                    "item_id": "GL-11",
                    "attachment_id": "attachment-1",
                    "output_path": attachment_path
                }
            }
        })
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"list_board_items","arguments":{{"space_id":"9001"}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{{"name":"get_board_item","arguments":{{"space_id":"9001","item_id":"GL-11"}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{{"name":"create_board_item","arguments":{{"space_id":"9001","item":{{"title":"Created through MCP"}}}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{{"name":"update_board_item","arguments":{{"space_id":"9001","item_id":"GL-11","item":{{"version":1,"title":"Updated through MCP"}}}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{{"name":"add_board_item_comment","arguments":{{"space_id":"9001","item_id":"GL-11","body":"MCP comment"}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{{"name":"reorder_board_items","arguments":{{"space_id":"9001","reorder":{{"parent_id":null,"status":"in_progress","item_ids":["GL-11"]}}}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{{"name":"list_board_items","arguments":{{"space_id":"9002"}}}}}}"#
    )
    .unwrap();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{{"name":"list_board_items","arguments":{{"space_id":"9003"}}}}}}"#
    )
    .unwrap();
    drop(stdin);

    let status = child.wait().unwrap();
    assert!(status.success(), "space-mcp-server exited with {status}");
    let responses = String::from_utf8(stdout_reader.join().unwrap())
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(responses.len(), 11);
    for response in &responses[..10] {
        assert_eq!(response.pointer("/result/isError"), Some(&json!(false)));
    }
    assert_eq!(responses[10].pointer("/result/isError"), Some(&json!(true)));
    assert!(responses[10]
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .is_some_and(|text| text.contains("403") && text.contains("Project access denied")));
    assert_eq!(std::fs::read(attachment_path).unwrap(), b"diagnostic");
    let page = responses[0]
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .and_then(|value| serde_json::from_str::<Value>(value).ok())
        .unwrap();
    assert_eq!(page.get("next_cursor"), Some(&Value::Null));
    assert_eq!(page["coverage"]["complete"], true);
    let projects = page["items"].as_array().unwrap();
    assert_eq!(page["matched_total"], projects.len());
    let cloud_project = projects
        .iter()
        .find(|project| project["id"] == 9001)
        .unwrap();
    assert_eq!(cloud_project["id"], 9001);
    assert_eq!(
        cloud_project["space"],
        json!({"project_store": "backend", "space_id": "9001"})
    );
    let decoded = responses
        .iter()
        .take(10)
        .map(|response| {
            serde_json::from_str::<Value>(
                response
                    .pointer("/result/content/0/text")
                    .and_then(Value::as_str)
                    .unwrap(),
            )
            .unwrap()
        })
        .collect::<Vec<_>>();
    assert_eq!(decoded[1][0]["id"], "attachment-1");
    assert_eq!(decoded[3][0]["id"], "GL-11");
    assert_eq!(decoded[4]["id"], "GL-11");
    assert_eq!(decoded[5]["id"], "GL-12");
    assert_eq!(decoded[6]["title"], "Updated through MCP");
    assert_eq!(decoded[7]["body"], "MCP comment");
    assert_eq!(decoded[8]["items"][0]["status"], "in_progress");
    assert_eq!(decoded[9][0]["id"], "OTHER-21");
    assert_eq!(decoded[9][0]["cloud_project_id"], 9002);
    server.abort();
}
