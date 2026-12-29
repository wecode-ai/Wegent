// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::Duration;

use brz_redis::{EncodeRedisArg, EncodeRedisArgs, FromRedisBulk, RedisResult, RedisValues};
use serde_json::json;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Col};

use super::*;
use crate::delivery::DeviceStream;

const DEVICE: Delivery<'static> = Delivery::Device(DeviceStream {
    owner: 5,
    devices: [Some("pr5443"), None, None],
    attempt: "7",
});

// The SQL fixture has no run-metric timestamp. Stream cleanup is best effort
// and can use the default unsupported arbitrary command without a Redis server.
struct NoRedis;
impl Redis for NoRedis {
    async fn get<K: EncodeRedisArg + Send, R: FromRedisBulk + Send>(
        &self,
        _: K,
    ) -> RedisResult<Option<R>> {
        unreachable!()
    }
    async fn set<K: EncodeRedisArg + Send, V: EncodeRedisArg + Send>(
        &self,
        _: K,
        _: V,
    ) -> RedisResult<()> {
        unreachable!()
    }
    async fn mget<K: EncodeRedisArgs + Send, R: FromRedisBulk + Send>(
        &self,
        _: K,
    ) -> RedisResult<Vec<Option<R>>> {
        unreachable!()
    }
    async fn del_many<K: EncodeRedisArgs + Send>(&self, _: K) -> RedisResult<i64> {
        unreachable!()
    }
    async fn pfcount<K: EncodeRedisArgs + Send>(&self, _: K) -> RedisResult<i64> {
        unreachable!()
    }
    async fn hget<K: EncodeRedisArg + Send, F: EncodeRedisArg + Send, R: FromRedisBulk + Send>(
        &self,
        _: K,
        _: F,
    ) -> RedisResult<Option<R>> {
        unreachable!()
    }
    async fn hmget<K: EncodeRedisArg + Send, F: EncodeRedisArgs + Send, R: FromRedisBulk + Send>(
        &self,
        _: K,
        _: F,
    ) -> RedisResult<RedisValues<R>> {
        unreachable!()
    }
}

fn one_row(row: Row) -> (Row, Vec<Row>) {
    (row.clone(), vec![row])
}

fn projected_row(size: usize, fields: &[(usize, &'static str, Col)]) -> Row {
    let mut row = vec![("unused", Col::Null); size];
    for (index, name, value) in fields {
        row[*index] = (*name, value.clone());
    }
    row
}

async fn exercise_retry(
    delivery: Delivery<'_>,
    subtask_errors: &[u16],
    parent_errors: &[u16],
    existing_result: Option<Value>,
) -> (
    MysqlResult<Option<Transition>>,
    Vec<String>,
    Vec<Value>,
    Vec<Value>,
) {
    let subtask_errors = Mutex::new(VecDeque::from(subtask_errors.to_vec()));
    let parent_errors = Mutex::new(VecDeque::from(parent_errors.to_vec()));
    let existing_result =
        existing_result.map_or(Col::Null, |result| Col::Text(python_dumps(&result)));
    let subtask_writes = Arc::new(Mutex::new(Vec::<Value>::new()));
    let parent_writes = Arc::new(Mutex::new(Vec::<Value>::new()));
    let replay = Arc::new(AtomicBool::new(false));
    let read_replay = replay.clone();
    let last_result = subtask_writes.clone();
    let last_parent = parent_writes.clone();
    let captured_subtasks = subtask_writes.clone();
    let captured_parents = parent_writes.clone();
    let fixture = MysqlRows::start_with_update_hook(
        move |sql| {
            if sql.starts_with("UPDATE ") {
                (vec![], vec![])
            } else if sql.contains("FROM subtasks") {
                let (status, result) =
                    if sql.ends_with("FOR UPDATE") && !read_replay.load(Ordering::Relaxed) {
                        ("RUNNING", existing_result.clone())
                    } else {
                        let writes = last_result.lock().unwrap();
                        ("COMPLETED", Col::Text(python_dumps(writes.last().unwrap())))
                    };
                one_row(projected_row(
                    23,
                    &[
                        (0, "id", Col::I64(7)),
                        (2, "task_id", Col::I64(91)),
                        (13, "status", Col::Text(status.into())),
                        (15, "result", result),
                        (
                            subtask_column_index("executor_name").unwrap(),
                            "executor_name",
                            Col::Text("device-pr5443".into()),
                        ),
                        (
                            subtask_column_index("executor_namespace").unwrap(),
                            "executor_namespace",
                            Col::Text("user-5".into()),
                        ),
                    ],
                ))
            } else {
                assert!(
                    sql.contains("FROM tasks") || sql.contains("FROM `tasks`"),
                    "{sql}"
                );
                let task = if read_replay.load(Ordering::Relaxed) {
                    python_dumps(last_parent.lock().unwrap().last().unwrap())
                } else {
                    r#"{"status":{"status":"RUNNING"}}"#.into()
                };
                one_row(projected_row(
                    12,
                    &[
                        (1, "user_id", Col::I64(5)),
                        (6, "is_active", Col::I64(1)),
                        (5, "json", Col::Text(task)),
                    ],
                ))
            }
        },
        move |sql, packet| {
            let start = packet.iter().position(|byte| *byte == b'{').unwrap();
            let result = serde_json::Deserializer::from_slice(&packet[start..])
                .into_iter::<Value>()
                .next()
                .unwrap()
                .unwrap();
            if sql.starts_with("UPDATE subtasks ") {
                captured_subtasks.lock().unwrap().push(result);
                subtask_errors.lock().unwrap().pop_front()
            } else {
                assert!(sql.starts_with("UPDATE tasks "), "{sql}");
                captured_parents.lock().unwrap().push(result);
                parent_errors.lock().unwrap().pop_front()
            }
        },
    )
    .await;
    let ctx = CompletionStore {
        mysql: &fixture.mysql,
        redis: &NoRedis,
        tables: super::sql::Tables {
            tasks: "tasks",
            subtasks: "subtasks",
        },
        dispatch_rejected: false,
        subscription_stream: false,
        task_store: None,
    };
    let result = Arc::new(full_reply());
    let persist = || {
        persist_terminal_transition(
            &ctx,
            91,
            7,
            "COMPLETED",
            Some(&result),
            None,
            None,
            None,
            None,
            None,
            Some((delivery, None)),
        )
    };
    let outcome = tokio::time::timeout(Duration::from_secs(5), persist())
        .await
        .expect("terminal write should not hang");
    let controls = fixture
        .requests()
        .into_iter()
        .map(|query| query.sql)
        .filter(|sql| matches!(sql.as_str(), "BEGIN" | "ROLLBACK" | "COMMIT"))
        .collect();
    let subtasks = subtask_writes.lock().unwrap().clone();
    let parents = parent_writes.lock().unwrap().clone();
    if let Ok(Some(Transition::Committed {
        reduced_result: Some(expected),
        ..
    })) = &outcome
    {
        replay.store(true, Ordering::Relaxed);
        let Ok(Some(Transition::Replay { result, .. })) =
            tokio::time::timeout(Duration::from_secs(5), persist())
                .await
                .expect("terminal replay should not hang")
        else {
            panic!("pending terminal delivery should replay the committed result");
        };
        assert_eq!(result.as_ref(), Some(expected));
    }
    (outcome, controls, subtasks, parents)
}

fn minimal_reply() -> Value {
    json!({"value": "reply", "blocks": [{"type": "text", "content": "answer"}]})
}

fn full_reply() -> Value {
    let mut result = minimal_reply();
    result["blocks"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type": "tool", "tool_output": "detail"}));
    result["sources"] = json!(["reference"]);
    result["standalone_chat_workspace_path"] = json!("/workspace/chats/task-91");
    result
}

#[tokio::test]
async fn deadlock_retries_the_full_result_and_commits() {
    let (outcome, controls, subtasks, parents) =
        exercise_retry(Delivery::Callback, &[1213], &[], None).await;
    assert!(matches!(
        outcome,
        Ok(Some(Transition::Committed {
            reduced_result: None,
            ..
        }))
    ));
    assert_eq!(controls, ["BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]);
    assert_eq!(subtasks, [full_reply(), full_reply()]);
    assert_eq!(parents[0]["status"]["result"], full_reply());
    assert_eq!(
        parents[0]["spec"]["standaloneChatWorkspacePath"],
        "/workspace/chats/task-91"
    );
}

#[tokio::test]
async fn packet_rejection_on_either_write_retries_with_only_reply_text() {
    for (delivery, subtask, parent) in [
        (Delivery::Callback, &[1153][..], &[][..]),
        (DEVICE, &[][..], &[1406][..]),
    ] {
        let (outcome, controls, subtasks, parents) =
            exercise_retry(delivery, subtask, parent, None).await;
        let Ok(Some(Transition::Committed { reduced_result, .. })) = outcome else {
            panic!("reduced terminal transaction should commit");
        };
        assert_eq!(reduced_result.as_ref(), subtasks.last());
        assert_eq!(controls, ["BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]);
        assert_eq!(subtasks, [full_reply(), minimal_reply()]);
        let parent = parents.last().unwrap();
        assert_eq!(parent["status"]["result"], minimal_reply());
        assert_eq!(
            parent["spec"]["standaloneChatWorkspacePath"],
            "/workspace/chats/task-91"
        );
        assert_eq!(parent["metadata"]["labels"][delivery.label(7)], "notify");
    }
}

#[tokio::test]
async fn size_retry_preserves_running_subtask_metadata() {
    let existing = json!({
        "silent_exit": true,
        "silent_exit_reason": "max_steps",
        "_chat_metrics": {"shell": "Chat"},
        "sources": ["discarded"],
    });
    let (outcome, controls, subtasks, _) =
        exercise_retry(DEVICE, &[], &[1406], Some(existing)).await;
    let Ok(Some(Transition::Committed { reduced_result, .. })) = outcome else {
        panic!("reduced terminal transaction should commit");
    };
    assert_eq!(reduced_result.as_ref(), subtasks.last());
    assert_eq!(controls, ["BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]);
    assert_eq!(
        subtasks[1],
        json!({
            "value": "reply",
            "blocks": [{"type": "text", "content": "answer"}],
            "_chat_metrics": {"shell": "Chat"},
            "silent_exit": true,
            "silent_exit_reason": "max_steps",
        }),
    );
}

#[tokio::test]
async fn deadlock_after_size_rejection_retries_the_reduced_write() {
    let (outcome, controls, subtasks, parents) =
        exercise_retry(Delivery::Callback, &[], &[1406, 1213], None).await;
    assert!(matches!(outcome, Ok(Some(Transition::Committed { .. }))));
    assert_eq!(
        controls,
        ["BEGIN", "ROLLBACK", "BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]
    );
    assert_eq!(subtasks, [full_reply(), minimal_reply(), minimal_reply()]);
    assert_eq!(parents[0]["status"]["result"], full_reply());
    assert_eq!(parents[1]["status"]["result"], minimal_reply());
    assert_eq!(parents[2]["status"]["result"], minimal_reply());
}

#[tokio::test]
async fn repeated_size_failure_rolls_back_and_returns_the_last_mysql_error() {
    let (outcome, controls, subtasks, _) =
        exercise_retry(DEVICE, &[1213], &[1153, 1406], None).await;
    assert!(matches!(outcome, Err(error) if error.database_code() == Some(1406)));
    assert_eq!(
        controls,
        [
            "BEGIN", "ROLLBACK", "BEGIN", "ROLLBACK", "BEGIN", "ROLLBACK"
        ]
    );
    assert_eq!(subtasks, [full_reply(), full_reply(), minimal_reply()]);
}
