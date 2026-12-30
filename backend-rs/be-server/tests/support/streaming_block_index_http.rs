// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! User story: a long streaming turn retains ordered blocks and tool results,
//! including provider IDs that resemble internal metadata, through completion.
use std::{sync::Arc, time::Duration};

use brz_mysql::Json;
use brz_redis::Redis;
use serde_json::{Value, json};
use wegent_backend_rs::{build_app_state, task_store::DefaultTaskStore};

use super::{fixture::Fixture, http_e2e};

struct Callback {
    client: brz_http::Client,
    url: String,
    task_id: i64,
    subtask_id: i64,
}

impl Callback {
    async fn send(&self, event_type: &str, data: Value) {
        let Self {
            client,
            url,
            task_id,
            subtask_id,
        } = self;
        let response = client
            .post(url.as_str())
            .unwrap()
            .json(&json!({
                "task_id": task_id, "subtask_id": subtask_id,
                "event_type": event_type, "data": data,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200, "{event_type}");
    }
}

async fn run_turn(
    fixture: &Fixture,
    scenario: impl AsyncFnOnce(&brz_redis::RedisService, &str, &str, &Callback),
) -> Vec<Value> {
    http_e2e::require_loopback_services();
    // Offset and delivery receipts outlive the list. Each run needs a new
    // identity even when the disposable Redis service is reused.
    let mut bytes = [0; 8];
    getrandom::getrandom(&mut bytes).expect("random streaming fixture ID");
    let task_id = (i64::from_le_bytes(bytes) & ((1 << 50) - 1)) | (1 << 50);
    let subtask_id = task_id + 1;
    http_e2e::seed_task(&fixture.mysql, "tasks", task_id, 7).await;
    fixture.seed_running_subtask(task_id, subtask_id, 7).await;
    fixture
        .mysql
        .execute(
            "UPDATE tasks SET json = JSON_SET(json, '$.status.status', 'RUNNING') WHERE id = ?",
            (task_id,),
        )
        .await
        .unwrap();
    let mut state = build_app_state().await.unwrap();
    state.mysql = fixture.mysql.clone();
    state.task_store = Arc::new(DefaultTaskStore::new(fixture.mysql.clone()));
    let redis = state.redis.clone().expect("real Redis");
    let list_key = format!("chat:streaming:blocks:{subtask_id}");
    let index_key = format!("chat:streaming:blocks_index:{subtask_id}");
    let (url, stop, server) = http_e2e::start_callback_server(state).await;
    let client = brz_http::Client::builder()
        .timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let callback = Callback {
        client,
        url,
        task_id,
        subtask_id,
    };
    scenario(&redis, &list_key, &index_key, &callback).await;
    let mut completed = redis
        .subscribe(format!("callback:channel:{subtask_id}"))
        .await
        .unwrap();
    callback
        .send("response.completed", json!({"response": {"output": []}}))
        .await;
    let event = http_e2e::next_callback(&mut completed).await;
    assert_eq!(event["type"], "done");
    let saved: Json<Value> = fixture
        .mysql
        .fetch_one("SELECT result FROM subtasks WHERE id = ?", (subtask_id,))
        .await
        .unwrap();
    let stored = saved.0["blocks"]
        .as_array()
        .expect("persisted streaming blocks");
    let remaining: i64 = redis
        .command({
            let mut command = brz_redis::cmd("EXISTS");
            command
                .arg_encoded(&list_key)
                .unwrap()
                .arg_encoded(&index_key)
                .unwrap();
            command
        })
        .await
        .unwrap();
    assert_eq!(remaining, 0, "completion cleans both list and index");
    completed.close().await.unwrap();
    stop.send(()).unwrap();
    server.await.unwrap();
    stored.clone()
}

pub async fn verify(fixture: &Fixture) {
    let stored = run_turn(fixture, async |redis, list_key, _index_key, callback| {
        let mut expected_ids = Vec::new();
        for id in ["_watermark_id", "_watermark", "block:a"] {
            callback
                .send(
                    "response.block.created",
                    json!({"block": {
                        "id": id, "type": "tool", "tool_use_id": id,
                        "status": "pending", "tool_output": "original",
                    }}),
                )
                .await;
            expected_ids.push(id.to_string());
        }
        for number in 0..40 {
            let tool = format!("tool-{number}");
            let text = format!("text-{number}");
            callback
                .send(
                    "response.block.created",
                    json!({"block": {
                        "id": tool, "type": "tool", "tool_use_id": tool, "status": "pending",
                    }}),
                )
                .await;
            callback
                .send(
                    "response.block.updated",
                    json!({"block_id": tool,
                        "updates": {"status": "done", "tool_output": format!("output-{number}")}
                    }),
                )
                .await;
            callback
                .send(
                    "response.reasoning_summary_text.delta",
                    json!({"delta": format!("reason-{number}")}),
                )
                .await;
            callback
                .send(
                    "response.output_text.delta",
                    json!({"delta": format!("text-{number}"),
            "block_id": text, "block_offset": 0}),
                )
                .await;
        }
        // Another writer's unindexed append must be found beyond the current watermark.
        redis
            .rpush(
                list_key,
                (r#"{"id":"legacy","type":"tool","status":"pending"}"#,),
            )
            .await
            .unwrap();
        callback
            .send(
                "response.block.updated",
                json!({"block_id": "legacy", "updates": {"status": "done"}}),
            )
            .await;
        for id in &expected_ids {
            callback
                .send(
                    "response.block.updated",
                    json!({"block_id": id,
            "updates": {"status": "done", "tool_output": "updated"}}),
                )
                .await;
        }
        // Stored metadata keeps every block in original order before completion.
        let raw: Vec<String> = redis.lrange(list_key, 0, -1).await.unwrap();
        let blocks: Vec<Value> = raw
            .iter()
            .map(|raw| serde_json::from_str(raw).unwrap())
            .collect();
        assert_eq!(blocks.len(), 124);
        assert_eq!(
            blocks
                .iter()
                .filter(|block| block["id"] == "_watermark_id")
                .count(),
            1
        );
        assert_eq!(blocks[0]["tool_output"], "updated");
        for number in 0..40 {
            let tool = &blocks[3 + number * 3];
            assert_eq!(tool["id"], format!("tool-{number}"));
            assert_eq!(tool["tool_output"], format!("output-{number}"));
            assert_eq!(blocks[4 + number * 3]["type"], "thinking");
            assert_eq!(blocks[5 + number * 3]["id"], format!("text-{number}"));
        }
    })
    .await;
    assert_eq!(stored.len(), 124);
    assert!(
        stored
            .iter()
            .all(|block| block.get("_content_key").is_none())
    );
    assert!(stored.iter().all(|block| block["status"] == "done"));
    assert_eq!(stored[5]["content"], "text-0");
    assert_eq!(stored[122]["content"], "text-39");
}

pub async fn verify_recovery(fixture: &Fixture) {
    // A provider reuses a tool ID after the derived index expires. Only the
    // newest occurrence should receive the late result, even across pages.
    let output = "x".repeat(1024 * 1024 + 1);
    let stored = run_turn(fixture, async |redis, list, index, callback| {
        callback.send("response.block.created", json!({"block":{
            "id":"shared","type":"tool","tool_use_id":"shared","status":"done","tool_output":"first"
        }})).await;
        redis.del(index).await.unwrap();
        redis.hset(index, "block:shared", 0).await.unwrap();
        let mut blocks: Vec<String> = (0..256)
            .map(|i| {
                json!({
                    "id":format!("step-{i}"),"type":"tool","status":"done"
                })
                .to_string()
            })
            .collect();
        blocks.push(
            json!({"id":"large","type":"tool","status":"done","tool_output":output}).to_string(),
        );
        blocks.push(
            json!({"id":"shared","type":"tool","tool_use_id":"shared","status":"pending"})
                .to_string(),
        );
        redis.rpush(list, blocks).await.unwrap();
        callback
            .send(
                "response.block.updated",
                json!({"block_id":"shared",
            "updates":{"status":"done","tool_output":"latest"}}),
            )
            .await;
        // Before completion Redis retains both physical positions.
        for (pos, expected) in [(0, "first"), (258, "latest")] {
            let rows: Vec<String> = redis.lrange(list, pos, pos).await.unwrap();
            let block: Value = serde_json::from_str(&rows[0]).unwrap();
            assert_eq!(block["id"], "shared");
            assert_eq!(block["tool_output"], expected);
            assert_eq!(block["status"], "done");
        }
        callback
            .send(
                "response.output_text.delta",
                json!({"delta":"完成","block_id":"answer","block_offset":0}),
            )
            .await;
        redis.del(index).await.unwrap();
        callback
            .send(
                "response.output_text.delta",
                json!({"delta":"!","block_id":"next","block_offset":0}),
            )
            .await;
    })
    .await;
    // Completion merges by ID in first-seen order, taking the latest result.
    assert_eq!(stored.len(), 260);
    assert_eq!(stored[0]["id"], "shared");
    assert_eq!(stored[0]["tool_output"], "latest");
    assert_eq!(stored.iter().filter(|b| b["id"] == "shared").count(), 1);
    assert_eq!(stored[257]["tool_output"].as_str(), Some(output.as_str()));
    assert_eq!(stored[258]["content"], "完成");
    assert_eq!(stored[259]["content"], "!");
    assert!(stored.iter().all(|block| block["status"] == "done"));
}
