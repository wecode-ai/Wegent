// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};

async fn call(
    state: &Arc<SubscriptionState>,
    token: Option<&str>,
    name: &str,
    args: Value,
) -> Value {
    let body = json!({"jsonrpc":"2.0", "id":7, "method":"tools/call",
        "params":{"name":name,"arguments":args}});
    let response = subscription_sse_post(
        state,
        Some("application/json, text/event-stream"),
        Some("application/json"),
        Some("2025-11-25"),
        token,
        None,
        None,
        &serde_json::to_vec(&body).unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let reply: Value = serde_json::from_slice(body_bytes(&response)).unwrap();
    assert_eq!(reply["id"], 7);
    if reply["result"]["isError"] == true {
        return reply["result"].clone();
    }
    if let Some(text) = reply["result"]["content"][0]["text"].as_str() {
        serde_json::from_str(text).unwrap()
    } else {
        reply
    }
}

#[tokio::test]
async fn all_advertised_tools_check_personal_access_and_unknown_tools_still_fail() {
    let state = test_state().await;
    let group = scoped_token(&state, true);
    for tool in SUBSCRIPTION_TOOLS {
        for token in [None, Some(group.as_str())] {
            assert_eq!(
                call(&state, token, tool.name, json!({"subscription_id":"42","display_name":"report","trigger_type":"cron","prompt_template":"report","preview_id":"preview_test"})).await,
                json!({"error":"Authentication required"})
            );
        }
    }
    let unknown = call(&state, None, "unknown_subscription", json!({})).await;
    assert_eq!(
        unknown,
        json!({"content":[{"type":"text","text":"Unknown tool: unknown_subscription"}],"isError":true})
    );
    let missing = call(&state, None, "get_subscription", json!({})).await;
    assert_eq!(missing["isError"], true);
    assert!(
        missing["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("subscription_id\n  Field required")
    );
    assert!(missing.get("structuredContent").is_none());
}

#[tokio::test]
async fn list_rejects_bad_pagination_and_trigger_before_reading() {
    let state = test_state().await;
    let token = task_token_for(&state);
    for (args, message) in [
        (
            json!({"offset":-1}),
            "offset must be greater than or equal to 0",
        ),
        (json!({"limit":0}), "limit must be between 1 and 100"),
        (json!({"limit":101}), "limit must be between 1 and 100"),
        (
            json!({"trigger_type":"monthly"}),
            "Invalid trigger_type: monthly",
        ),
    ] {
        assert_eq!(
            call(&state, Some(&token), "list_subscriptions", args).await,
            json!({"success":false,"error":message})
        );
    }
    let reply = call(&state,Some(&token),"create_subscription",json!({
      "display_name":"news","trigger_type":"cron","prompt_template":"summarize","preview_id":"preview_expired"
    })).await;
    assert_eq!(reply["success"], false);
    assert!(reply["error"].as_str().unwrap().contains("预览已过期"));
}

fn row(id: i32, internal: Value) -> Row {
    let document = json!({"spec":{"displayName":"report","promptTemplate":"private","trigger":{"type":"cron","cron":{"expression":"0 10 * * *","timezone":"Asia/Shanghai"}}}, "_internal":internal});
    vec![
        ("kinds_id", SqlValue::I32(id)),
        ("kinds_user_id", SqlValue::I32(4097)),
        ("kinds_kind", SqlValue::Text("Subscription".into())),
        ("kinds_name", SqlValue::Text(format!("report-{id}"))),
        ("kinds_namespace", SqlValue::Text("default".into())),
        ("kinds_json", SqlValue::Text(document.to_string())),
        ("kinds_is_active", SqlValue::I8(1)),
        ("kinds_created_at", SqlValue::DateTime),
        ("kinds_updated_at", SqlValue::DateTime),
    ]
}

#[tokio::test]
async fn list_filters_before_offset_and_omits_detail_fields() {
    let db = MysqlRows::start_results(|sql| {
        assert!(
            sql.contains("kinds.user_id = ?")
                && sql.contains("kinds.is_active = true")
                && sql.contains("ORDER BY kinds.updated_at DESC")
        );
        let rows = vec![
            row(9, json!({"trigger_type":"cron","is_rental":true})),
            row(8, json!({"trigger_type":"event"})),
            row(7, json!({"trigger_type":"cron","enabled":false})),
            row(6, json!({"trigger_type":"cron"})),
            row(5, json!({"trigger_type":"cron","enabled":true})),
            row(4, json!({"trigger_type":"cron"})),
            row(3, json!({"trigger_type":"cron"})),
        ];
        (rows[0].clone(), rows)
    })
    .await;
    let state = state_with_mysql(db.mysql.clone());
    let token = task_token_for(&state);
    let reply = call(
        &state,
        Some(&token),
        "list_subscriptions",
        json!({"enabled":"yes","trigger_type":"cron","offset":"1","limit":2}),
    )
    .await;
    assert_eq!(reply["total"], 4);
    assert_eq!(reply["returned"], 2);
    assert_eq!(reply["offset"], 1);
    assert_eq!(reply["limit"], 2);
    assert_eq!(reply["invalid_schedule_count"], 0);
    assert_eq!(reply["items"][0]["id"], 5);
    assert_eq!(reply["items"][1]["management_url"], "/subscriptions/4");
    for item in reply["items"].as_array().unwrap() {
        for key in [
            "prompt_template",
            "visibility",
            "webhook_secret",
            "source_owner_username",
        ] {
            assert!(item.get(key).is_none());
        }
    }
    assert_eq!(
        db.requests()
            .iter()
            .find(|r| r.sql.contains("FROM kinds"))
            .unwrap()
            .first_integer,
        Some(4097)
    );
}

#[tokio::test]
async fn list_persists_expiry_before_filtering_by_enabled() {
    let db = MysqlRows::start_results(|sql| {
        if sql.starts_with("UPDATE ") {
            return (vec![], vec![]);
        }
        let expired = row(
            3,
            json!({"trigger_type":"cron","enabled":true,"expires_at":"2000-01-01T00:00:00+00:00"}),
        );
        (
            expired.clone(),
            vec![expired, row(2, json!({"trigger_type":"cron"}))],
        )
    })
    .await;
    let state = state_with_mysql(db.mysql.clone());
    let token = task_token_for(&state);
    let reply = call(
        &state,
        Some(&token),
        "list_subscriptions",
        json!({"enabled":false}),
    )
    .await;
    assert_eq!(reply["total"], 1);
    assert_eq!(reply["limit"], 20);
    assert_eq!(reply["items"][0]["id"], 3);
    assert_eq!(reply["items"][0]["enabled"], false);
    assert_eq!(reply["items"][0]["is_expired"], true);
    assert_eq!(
        db.queries()
            .iter()
            .filter(|q| q.starts_with("UPDATE kinds SET"))
            .count(),
        1
    );
    assert!(
        db.requests()
            .iter()
            .any(|r| r.sql.eq_ignore_ascii_case("COMMIT"))
    );
}

fn subscription_with_workspace(internal: Value) -> Row {
    let mut subscription = row(8, json!({}));
    let document = json!({
        "spec":{"workspaceRef":{"name":"docs"}},
        "_internal":internal
    });
    subscription
        .iter_mut()
        .find(|(key, _)| *key == "kinds_json")
        .unwrap()
        .1 = SqlValue::Text(document.to_string());
    subscription
}

#[tokio::test]
async fn detail_resolves_a_legacy_workspace_ref_for_the_subscription_owner() {
    let db = MysqlRows::start_results(|sql| {
        let result = if sql.contains("FROM kinds") {
            subscription_with_workspace(json!({}))
        } else {
            let workspace = json!({"spec":{"repository":{
                "gitRepo":"docs","gitDomain":"git.example","branchName":"main"
            }}});
            vec![("json", SqlValue::Text(workspace.to_string()))]
        };
        (result.clone(), vec![result])
    })
    .await;
    let state = state_with_mysql(db.mysql.clone());
    let token = task_token_for(&state);
    let result = call(
        &state,
        Some(&token),
        "get_subscription",
        json!({"subscription_id":8}),
    )
    .await;
    let item = &result["subscription"];
    assert_eq!(item["git_repo"], "docs");
    assert_eq!(item["git_domain"], "git.example");
    assert_eq!(item["branch_name"], "main");
    assert_eq!(item["workspace_id"], Value::Null);
    assert!(
        db.requests()
            .iter()
            .any(|r| r.sql.contains("kind = 'Workspace'") && r.first_integer == Some(4097))
    );
}

#[tokio::test]
async fn deleted_explicit_workspace_does_not_fall_back_to_a_matching_name() {
    let db = MysqlRows::start_results(|sql| {
        if sql.contains("FROM kinds") {
            let row = subscription_with_workspace(json!({"workspace_id":12}));
            (row.clone(), vec![row])
        } else {
            (vec![("id", SqlValue::I32(12))], vec![])
        }
    })
    .await;
    let state = state_with_mysql(db.mysql.clone());
    let token = task_token_for(&state);
    let result = call(
        &state,
        Some(&token),
        "get_subscription",
        json!({"subscription_id":8}),
    )
    .await;
    assert_eq!(result["subscription"]["workspace_id"], 12);
    assert_eq!(result["subscription"]["git_repo"], Value::Null);
    let requests = db.requests();
    let mut lookups = requests
        .iter()
        .filter(|r| r.sql.contains("kind = 'Workspace'"));
    assert_eq!(lookups.next().unwrap().first_integer, Some(12));
    assert!(lookups.next().is_none());
}
