// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::subscriptions_list::{KindRow, convert::convert_to_subscription_in_db};

#[test]
fn tool_requires_preview_and_its_owner_and_team() {
    let mut input = json!({"display_name":"report","trigger_type":"cron","prompt_template":"run"});
    assert!(
        required_arguments(input.as_object().unwrap())
            .unwrap_err()
            .contains("preview_id")
    );
    input["preview_id"] = json!("preview_12345678");
    assert_eq!(
        required_arguments(input.as_object().unwrap()).unwrap(),
        "preview_12345678"
    );
    let mut preview = json!({"user_id":5,"team_id":null});
    assert_eq!(
        validate_preview(preview.as_object().unwrap(), 5),
        Err(NO_TEAM)
    );
    preview["team_id"] = json!(6);
    assert_eq!(
        validate_preview(preview.as_object().unwrap(), 7),
        Err(INVALID_PREVIEW)
    );
    assert!(validate_preview(preview.as_object().unwrap(), 5).is_ok());
}

#[test]
fn name_uses_a_bounded_ascii_slug_and_random_hex_suffix() {
    for (display, slug) in [("公告", "subscription"), ("Daily A_B/1！", "daily-a-b1")] {
        let name = unique_name(display).unwrap();
        let suffix = name.strip_prefix(&format!("sub-{slug}-")).unwrap();
        assert_eq!(suffix.len(), 8);
        assert!(
            suffix
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
    }
    assert_eq!(unique_name(&"X".repeat(60)).unwrap().len(), 63);
}

#[test]
fn saved_configuration_wins_and_request_cannot_inject_extra_create_fields() {
    let mut preview = json!({
        "user_id":5,"team_id":6,"team_namespace":"team","model_name":"llm",
        "display_name":"报告","prompt_template":"approved","trigger_type":"interval",
        "trigger_config":{"value":2,"unit":"hours"},"preserve_history":true,
        "expires_at":"not a date"
    });
    let args = json!({
        "display_name":"changed","prompt_template":"changed","team_id":42,
        "trigger_type":"cron","trigger_config":{},"description":"desc",
        "history_message_count":17, "preserve_history":false,"visibility":"public",
        "workspace_id":111
    });
    let preview = preview.as_object_mut().unwrap();
    apply_defaults(preview, args.as_object().unwrap());
    let body = creation_body(preview, "sub-x-12345678".into()).unwrap();
    assert_eq!(body["display_name"], "报告");
    assert_eq!(body["prompt_template"], "approved");
    assert_eq!(body["trigger_type"], "interval");
    assert_eq!(body["trigger_config"]["value"], 2);
    assert_eq!(body["team_id"], 6);
    assert_eq!(
        body["model_ref"],
        json!({"name":"llm","namespace":"default"})
    );
    assert_eq!(body["description"], "desc");
    assert_eq!(body["history_message_count"], 17);
    assert_eq!(body["preserve_history"], true);
    assert_eq!(body["retry_count"], 1);
    for excluded in ["workspace_id", "visibility", "expires_at"] {
        assert!(body.get(excluded).is_none());
    }
    assert!(Create::from_value(body).is_ok());
}

#[test]
fn creation_returns_only_public_fields_and_a_formatted_next_run() {
    let row = KindRow {
        id: 23,
        user_id: 5,
        kind: "Subscription".into(),
        name: "sub-task-01234567".into(),
        namespace: "default".into(),
        is_active: 1,
        created_at: Default::default(),
        updated_at: Default::default(),
        json: brz_mysql::Json(
            json!({"spec":{"displayName":"报告","promptTemplate":"private"},
                "_internal":{"next_execution_time":"2026-01-02T09:00:00","webhook_secret":"secret"}}),
        ),
    };
    let mut item = convert_to_subscription_in_db(&row, &Default::default());
    let preview = json!({"trigger_type":"interval","trigger_config":{"value":2,"unit":"hours"},"preserve_history":true});
    let render = |item: &SubscriptionItem| {
        serde_json::from_str::<Value>(&success(item, preview.as_object().unwrap())).unwrap()
    };
    let response = render(&item);
    assert_eq!(
        response,
        json!({
            "success":true,
            "subscription":{"id":23,"name":"sub-task-01234567","display_name":"报告","trigger_type":"interval",
                "trigger_summary":"每 2 小时执行","next_execution_time":"2026-01-02T09:00:00","preserve_history":true,"enabled":true},
            "message":"订阅任务创建成功！将于 2026-01-02 09:00:00 首次执行。",
            "management_url":"/subscriptions/23",
        })
    );
    item.next_execution_time = None;
    assert_eq!(render(&item)["message"], "订阅任务创建成功！");
}

use crate::sql_test_support::{
    mysql_rows::{MysqlRows, Row, Value as Sql},
    redis_lease::RedisLease,
};
use crate::subscription::tests::state_with_mysql;
use std::sync::Arc;

fn creation_queries(sql: &str) -> (Row, Vec<Row>) {
    if sql.starts_with("INSERT INTO kinds ") {
        return (vec![], vec![]);
    }
    let refresh = sql.starts_with("SELECT kinds.id, kinds.user_id,");
    let team = sql.contains("kinds.kind = 'Team'");
    assert!(
        refresh || team || sql.contains("kinds.kind = 'Subscription'"),
        "{sql}"
    );
    let row = if refresh {
        let doc = json!({"spec":{"displayName":"Approved","promptTemplate":"approved prompt"},
            "_internal":{"team_id":6,"next_execution_time":"2026-01-02T09:00:00"}});
        vec![
            ("id", Sql::I32(1)),
            ("user_id", Sql::I32(5)),
            ("kind", Sql::Text("Subscription".into())),
            ("name", Sql::Text("sub-approved-12345678".into())),
            ("namespace", Sql::Text("default".into())),
            ("json", Sql::Text(doc.to_string())),
            ("is_active", Sql::I8(1)),
            ("created_at", Sql::DateTime),
            ("updated_at", Sql::DateTime),
        ]
    } else {
        vec![
            ("kinds_id", Sql::I32(6)),
            ("kinds_user_id", Sql::I32(5)),
            ("kinds_kind", Sql::Text("Team".into())),
            ("kinds_name", Sql::Text("team".into())),
            ("kinds_namespace", Sql::Text("default".into())),
            ("kinds_json", Sql::Text("{}".into())),
            ("kinds_is_active", Sql::I8(1)),
            ("kinds_created_at", Sql::DateTime),
            ("kinds_updated_at", Sql::DateTime),
        ]
    };
    if refresh || team {
        (row.clone(), vec![row])
    } else {
        (row, vec![])
    }
}

#[tokio::test]
async fn only_the_owner_can_consume_a_preview_and_create_once() {
    let mysql = MysqlRows::start_results(creation_queries).await;
    let lease = RedisLease::start().await;
    let redis = brz_redis::RedisService::single(&lease.address)
        .await
        .unwrap();
    let mut state = state_with_mysql(mysql.mysql.clone());
    let key = "subscription:preview:preview_12345678";
    let preview = json!({
        "user_id":5,"team_id":6,"display_name":"Approved","trigger_type":"interval",
        "trigger_config":{"value":2,"unit":"hours"},"prompt_template":"approved prompt",
        "preserve_history":true,
    });
    redis.set(key, preview.to_string()).await.unwrap();
    Arc::get_mut(&mut state).unwrap().redis = Some(redis);
    let args = json!({"preview_id":"preview_12345678","display_name":"Override","trigger_type":"cron","prompt_template":"other"});
    let args = args.as_object().unwrap();
    let denied = call(&state, 7, args).await.unwrap();
    assert_eq!(denied, failure(INVALID_PREVIEW));
    assert!(mysql.queries().is_empty());

    let response: Value = serde_json::from_str(&call(&state, 5, args).await.unwrap()).unwrap();
    assert_eq!(response["success"], true, "{response}");
    assert_eq!(response["subscription"]["display_name"], "Approved");
    assert_eq!(response["subscription"]["trigger_summary"], "每 2 小时执行");
    assert_eq!(response["management_url"], "/subscriptions/1");
    let before = mysql.queries();
    assert_eq!(before.len(), 4, "name check, team, insertion and refresh");
    assert!(before[2].starts_with("INSERT INTO kinds "));
    assert!(
        state
            .redis
            .as_ref()
            .unwrap()
            .get::<_, String>(key)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        call(&state, 5, args).await.unwrap(),
        failure(INVALID_PREVIEW)
    );
    assert_eq!(mysql.queries(), before);
}
