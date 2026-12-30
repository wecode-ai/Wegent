// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Exercise cache hits and misses over the actual Redis and MySQL clients.
use super::*;
use brz_redis::Redis;
use serde_json::json;
use std::sync::Arc;
use wegent_backend_test_support::{
    mysql_rows::{
        MysqlRows, Row,
        Value::{DateTime, I8, I64, Null, Text},
    },
    redis_lease::RedisLease,
};

fn subtask(id: i64) -> Row {
    vec![
        ("subtasks_id", I64(id)),
        ("subtasks_user_id", I64(7)),
        ("subtasks_task_id", I64(20)),
        ("subtasks_team_id", I64(3)),
        ("subtasks_title", Text("sample".into())),
        ("subtasks_bot_ids", Text("[41]".into())),
        ("subtasks_role", Text("USER".into())),
        ("subtasks_executor_namespace", Null),
        ("subtasks_executor_name", Null),
        ("subtasks_executor_deleted_at", I8(0)),
        ("subtasks_prompt", Text("hello".into())),
        ("subtasks_message_id", I64(id)),
        ("subtasks_parent_id", I64(0)),
        ("subtasks_status", Text("COMPLETED".into())),
        ("subtasks_progress", I64(100)),
        ("subtasks_result", Text("{}".into())),
        ("subtasks_error_message", Null),
        ("subtasks_created_at", DateTime),
        ("subtasks_updated_at", DateTime),
        ("subtasks_completed_at", DateTime),
        ("subtasks_sender_type", Text("".into())),
        ("subtasks_sender_user_id", I64(0)),
        ("subtasks_reply_to_subtask_id", I64(0)),
    ]
}

fn rows(sql: &str) -> (Row, Vec<Row>) {
    let row = if sql.contains("FROM tasks ") && sql.starts_with("SELECT tasks.") {
        vec![
            ("tasks_id", I64(20)),
            ("tasks_user_id", I64(7)),
            ("tasks_kind", Text("Task".into())),
            ("tasks_name", Text("example".into())),
            ("tasks_namespace", Text("default".into())),
            ("tasks_json", Text("{}".into())),
        ]
    } else if sql.contains("FROM `tasks`") {
        vec![("id", I64(20)), ("user_id", I64(7))]
    } else if sql.contains("FROM subtask_contexts") {
        vec![
            ("subtask_contexts_id", I64(11)),
            ("subtask_contexts_subtask_id", I64(2)),
            ("subtask_contexts_context_type", Text("attachment".into())),
            ("subtask_contexts_name", Text("a.txt".into())),
            ("subtask_contexts_status", Text("ready".into())),
            (
                "subtask_contexts_type_data",
                Text(r#"{"file_extension":"txt"}"#.into()),
            ),
        ]
    } else if sql.contains("FROM subtasks") && sql.contains("ORDER BY") {
        let candidate = |id| {
            vec![
                ("subtasks_id", I64(id)),
                ("subtasks_message_id", I64(id)),
                ("subtasks_created_at", DateTime),
            ]
        };
        return (candidate(1), vec![candidate(2), candidate(1)]);
    } else if sql.contains("FROM subtasks") {
        return (subtask(1), vec![subtask(1), subtask(2)]);
    } else {
        let shell = sql.starts_with("SELECT anon_1.owner_id AS anon_1_owner_id");
        let mut row = if shell {
            assert!(sql.contains("SELECT 0 AS owner_id, 'demo' AS name, 'default' AS namespace"));
            vec![
                ("anon_1_owner_id", I64(0)),
                ("anon_1_name", Text("demo".into())),
                ("anon_1_namespace", Text("default".into())),
            ]
        } else {
            assert!(sql.contains("kinds.kind = 'Model'"));
            vec![]
        };
        row.extend([
            ("kinds_id", I64(if shell { 9 } else { 8 })),
            ("kinds_user_id", I64(0)),
            (
                "kinds_kind",
                Text(if shell { "Shell" } else { "Model" }.into()),
            ),
            (
                "kinds_name",
                Text(if shell { "demo" } else { "example" }.into()),
            ),
            ("kinds_namespace", Text("default".into())),
            (
                "kinds_json",
                Text(
                    if shell {
                        r#"{"spec":{"shellType":"sample"}}"#
                    } else {
                        "{}"
                    }
                    .into(),
                ),
            ),
            ("kinds_is_active", I8(1)),
            ("kinds_created_at", DateTime),
            ("kinds_updated_at", DateTime),
        ]);
        row
    };
    (row.clone(), vec![row])
}

#[tokio::test]
async fn history_page_resolves_cached_bot_and_populates_public_model_cache() {
    let mysql = MysqlRows::start_results(rows).await;
    let server = RedisLease::start().await;
    let redis = brz_redis::RedisService::single(&server.address)
        .await
        .unwrap();
    let bot = json!({"id":41,"user_id":0,"kind":"Bot","name":"sample","namespace":"default","is_active":true,
        "created_at":"2025-09-01T01:00:00","updated_at":"2025-09-01T01:00:00",
        "json":{"kind":"Bot","metadata":{"name":"sample"},"status":{"state":"available"},
            "spec":{"shellRef":{"name":"demo","namespace":"default"},"modelRef":{"name":"example","namespace":"default"}}}});
    redis
        .set("kind:v2:data:Bot:41", bot.to_string())
        .await
        .unwrap();
    let state = TaskViewsState {
        publish_invitation: Arc::new(|_, _| Box::pin(async {})),
        mysql: mysql.mysql.clone(),
        redis: Some(redis.clone()),
        entity_resolvers: wegent_access::permissions::EntityResolvers::public(mysql.mysql.clone()),
        erp: Arc::new(wegent_directory::erp_provider::NoopErpProvider),
        task_store: Arc::new(wegent_task_store::task_store::DefaultTaskStore::new(
            mysql.mysql.clone(),
        )),
        auth: wegent_backend_config::AuthConfig {
            jwt_key: String::new(),
            legacy_jwt_keys: vec![],
            algorithm: "HS256".into(),
        },
        attachment_http: brz_http::Client::builder().build().unwrap(),
        video_result_urls: Arc::new(wegent_media::video_result_urls::NoVideoResultUrlRefresh),
        user_profile: Arc::new(wegent_backend_users::user_profile::DefaultUserViewExtension),
    };
    let cursor = Cursor::parse(Some(3), Some("2026-11-01T00:00:00"), Some("3"))
        .unwrap()
        .unwrap();
    let response = serde_json::to_value(page(&state, 7, 20, cursor, 1).await.unwrap()).unwrap();
    assert_eq!(response["has_more"], true);
    let item = &response["items"][0];
    assert_eq!(item["id"], 2);
    assert_eq!(item["contexts"][0]["file_extension"], "txt");
    assert_eq!(item["bots"][0]["shell_type"], "sample");
    assert_eq!(
        item["bots"][0]["agent_config"],
        json!({"bind_model":"example","bind_model_type":"public"})
    );
    let queries = mysql.queries();
    assert_eq!(queries.len(), 7);
    assert!(queries[5].starts_with("SELECT anon_1.owner_id"));
    assert!(queries[6].contains("kinds.kind = 'Model'"));
    let id: Option<String> = redis
        .get("kind:v2:idx:public:Model:default:example")
        .await
        .unwrap();
    assert_eq!(id.as_deref(), Some("8"));
    let data: Option<String> = redis.get("kind:v2:data:Model:8").await.unwrap();
    let cached: serde_json::Value = serde_json::from_str(&data.unwrap()).unwrap();
    assert_eq!(cached["id"], 8);
    assert_eq!(cached["kind"], "Model");
}
