// SPDX-License-Identifier: Apache-2.0
use super::*;
use brz_redis::Redis;
use serde_json::json;
use std::sync::Arc;
use wegent_backend_test_support::{
    mysql_rows::{MysqlRows, Row, Value::*},
    redis_lease::RedisLease,
};

struct NoTasks;
#[async_trait::async_trait]
impl wegent_backend_users::state::RuntimeTaskScope for NoTasks {
    async fn is_project_group(&self, _: i64, _: i64) -> brz_mysql::MysqlResult<bool> {
        panic!("agent readiness should not read tasks")
    }
}

fn dependency_rows(sql: &str) -> (Row, Vec<Row>) {
    if sql.contains("FROM resource_members")
        || sql.contains("kinds.user_id = 23")
        || sql.contains("kinds.kind = 'Shell' AND kinds.user_id = 157")
    {
        return (vec![("id", I64(0))], vec![]);
    }
    let (kind, name, owner, spec) = if sql.contains("kinds.kind = 'Ghost'") {
        ("Ghost", "helper", 157, json!({"systemPrompt":"hello"}))
    } else if sql.contains("kinds.kind = 'Shell'") {
        ("Shell", "shell", 0, json!({"shellType":"chat"}))
    } else if sql.contains("kinds.kind = 'Model'") {
        (
            "Model",
            "model",
            0,
            json!({"modelConfig":{"env":{"model":"demo"}}}),
        )
    } else {
        panic!("unexpected readiness query")
    };
    let mut row = vec![
        ("kinds_id", I64(13)),
        ("kinds_user_id", I64(owner)),
        ("kinds_kind", Text(kind.into())),
        ("kinds_name", Text(name.into())),
        ("kinds_namespace", Text("default".into())),
        (
            "kinds_json",
            Text(json!({"metadata":{"name":name},"spec":spec}).to_string()),
        ),
        ("kinds_is_active", I8(1)),
        ("kinds_created_at", DateTime),
        ("kinds_updated_at", DateTime),
    ];
    if kind != "Ghost" {
        row.insert(0, ("anon_1_name", Text(name.into())));
    }
    (row.clone(), vec![row])
}

#[tokio::test]
async fn single_agent_reads_owner_cache_and_checks_public_model_as_caller() {
    let db = MysqlRows::start_results(dependency_rows).await;
    let fixture = RedisLease::start().await;
    let redis = brz_redis::RedisService::single(&fixture.address)
        .await
        .unwrap();
    redis
        .set("kind:v2:idx:personal:Bot:157:default:agent", "99")
        .await
        .unwrap();
    let bot = json!({"id":99,"user_id":157,"kind":"Bot","name":"agent","json":{"metadata":{"name":"agent"},"spec":{"ghostRef":{"name":"helper"},"shellRef":{"name":"shell"},"modelRef":{"name":"model"}}}});
    redis
        .set("kind:v2:data:Bot:99", bot.to_string())
        .await
        .unwrap();
    let state = ResourceReadinessState {
        executor_manager: wegent_executor_manager::executor_manager::ExecutorManager::new(
            "http://127.0.0.1:1",
        )
        .unwrap(),
        activity: Default::default(),
        mysql: db.mysql.clone(),
        redis: Some(redis.clone()),
        runtime_task_scope: Arc::new(NoTasks),
        erp: Arc::new(wegent_directory::erp_provider::NoopErpProvider),
        entity_resolvers: wegent_access::permissions::EntityResolvers::public(db.mysql.clone()),
    };
    let user = UserRow {
        id: 23,
        user_name: "caller".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: brz_mysql::Json(brz_json::OpaqueJson::from(json!([]))),
        is_active: 1,
        role: "user".into(),
        auth_source: "local".into(),
        preferences: "{}".into(),
        created_at: Default::default(),
        updated_at: Default::default(),
    };
    let member = json!({"botRef":{"name":"agent"}});
    let team = super::tests::team(
        json!({"metadata":{"name":"team"},"spec":{"collaborationModel":"solo","members":[member,member]}}),
    );
    let status = ReadinessContext::single_agent_status(&state, &team, &user)
        .await
        .unwrap();
    assert_eq!(status, "available");
    let sql = db.queries();
    assert_eq!(sql.len(), 8);
    assert!(sql[0].contains("kinds.user_id = 157 AND kinds.kind = 'Ghost'"));
    assert!(sql[1].contains("kinds.kind = 'Shell' AND kinds.user_id = 157"));
    assert!(sql[2].contains("resource_members.resource_type = 'Shell'"));
    assert!(sql[3].contains("kinds.kind = 'Shell' AND kinds.user_id = 0"));
    assert!(sql[4].contains("kinds.kind = 'Model' AND kinds.user_id = 23"));
    assert!(sql[5].contains("resource_members.resource_type = 'Model'"));
    assert!(
        sql[6]
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .ends_with("kinds.kind = 'Model' ORDER BY kinds.id")
    );
    assert!(sql[7].contains("kinds.kind = 'Model' AND kinds.user_id = 0"));
    assert_eq!(
        redis
            .get::<_, i64>("kind:v2:idx:personal:Ghost:157:default:helper")
            .await
            .unwrap(),
        Some(13)
    );
    assert!(
        redis
            .get::<_, String>("kind:v2:data:Ghost:13")
            .await
            .unwrap()
            .is_some()
    );
}
