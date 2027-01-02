// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(in crate::runtime_work::handler) async fn wait_for_native_request(
    root: &std::path::Path,
    method: &str,
) -> Value {
    wait_for_nth_native_request(root, method, 1).await
}

pub(in crate::runtime_work::handler) async fn wait_for_nth_native_request(
    root: &std::path::Path,
    method: &str,
    count: usize,
) -> Value {
    let log = root.join("requests.jsonl");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            match tokio::fs::read(&log).await {
                Ok(bytes) => {
                    let mut seen = 0;
                    // The provider can still be appending the last line.
                    for line in bytes.split_inclusive(|byte| *byte == b'\n') {
                        if !line.ends_with(b"\n") {
                            break;
                        }
                        let request: Value = serde_json::from_slice(line).unwrap();
                        if request["method"] == method {
                            seen += 1;
                            if seen == count {
                                return request;
                            }
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => panic!("Reading native requests for {method}: {error}"),
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("Native provider did not receive request {count} for {method}"))
}

pub(in crate::runtime_work::handler) fn install_native_model_discovery(
    handler: &mut RuntimeWorkRpcHandler,
    root: &std::path::Path,
) {
    install_native_history(handler, root, vec![], None);
    fs::write(
        root.join("config_read.json"),
        json!({"config":{"model":"gpt-test","model_provider":"openai"}}).to_string(),
    )
    .unwrap();
    fs::write(root.join("model_list.json"), json!({"data":[{"id":"gpt-test","model":"gpt-test","isDefault":true,"defaultReasoningEffort":"none","supportedReasoningEfforts":[]}]}).to_string()).unwrap();
}

pub(in crate::runtime_work::handler) fn install_native_history(
    handler: &mut RuntimeWorkRpcHandler,
    root: &std::path::Path,
    turns: Vec<Value>,
    next_cursor: Option<&str>,
) {
    fs::create_dir_all(root).unwrap();
    let terminal_boundary = |turn: &Value| {
        matches!(
            turn["status"].as_str(),
            Some("completed" | "interrupted" | "failed")
        )
    };
    let item_count: usize = turns
        .iter()
        .map(|turn| {
            1 + turn["items"].as_array().unwrap().len() + usize::from(terminal_boundary(turn))
        })
        .sum();
    let padding = if next_cursor.is_some() {
        500usize.saturating_sub(item_count)
    } else {
        0
    };
    let mut entries: Vec<Value> = (0..padding)
        .map(|position| json!({"type":"realtime","position":position}))
        .collect();
    let mut metadata = Vec::new();
    for mut turn in turns {
        entries.push(json!({"type":"turnStarted","position":entries.len(),"turnId":turn["id"]}));
        for item in turn["items"].as_array().unwrap() {
            entries.push(
                json!({"type":"item","position":entries.len(),"turnId":turn["id"],"item":item}),
            );
        }
        if terminal_boundary(&turn) {
            entries.push(json!({
                "type":"turnCompleted","position":entries.len(),"turnId":turn["id"],
                "status":turn["status"],"completedAt":turn["completedAt"],
                "durationMs":turn["durationMs"],"error":turn["error"]
            }));
        }
        turn["items"] = json!([]);
        metadata.insert(0, turn);
    }
    for (method, response) in [
        ("initialize", json!({"userAgent":"test"})),
        ("thread_list", json!({"data":[],"nextCursor":null})),
        ("thread_unsubscribe", json!({"status":"notLoaded"})),
        (
            "thread_resume",
            json!({"thread":{"id":handler.local_task_link("task-1").and_then(|link| link.thread_id).unwrap_or_else(|| "thread-1".into()),"modelProvider":"~"}}),
        ),
        (
            "thread_read",
            json!({"thread":{"id":"thread-1","cwd":"/tmp/project","historyMode":"paginated"}}),
        ),
        (
            "thread_turns_list",
            json!({"data":metadata,"nextCursor":null}),
        ),
        (
            "thread_timeline_list",
            json!({"data":entries,"nextCursor":next_cursor}),
        ),
    ] {
        fs::write(root.join(format!("{method}.json")), response.to_string()).unwrap();
    }
    let binary = crate::native_history_fixture::install(root);
    handler.codex_app_server =
        CodexAppServerClient::isolated_for_test(binary.to_str().unwrap(), root.join("native-home"));
}
