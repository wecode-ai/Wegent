// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Subscription continuation and retry share the scheduler's history bounds.

use brz_mysql::{Json, MysqlResult};
use serde_json::Value;
use wegent_backend_persistence::request_sql::{RequestSql, RouteKey};
use wegent_execution_preparation::subscription::{HistoryLimit, history_limit};

pub fn is_subscription(task: &Value) -> bool {
    task.pointer("/metadata/labels/type")
        .and_then(Value::as_str)
        == Some("subscription")
}

pub async fn resolve_on(
    sql: &mut dyn RequestSql,
    task: &Value,
    user_id: i64,
    requested: Option<i64>,
    retained_subscription: bool,
) -> MysqlResult<Option<i64>> {
    if !retained_subscription && !is_subscription(task) {
        return Ok(requested);
    }
    if let Some(limit) = requested.or_else(|| history_limit().and_then(HistoryLimit::requested)) {
        return Ok(Some(limit.clamp(0, 50)));
    }
    let id = task
        .pointer("/metadata/labels/subscriptionId")
        .and_then(|id| match id {
            Value::String(id) if id.bytes().all(|c| c.is_ascii_digit()) => id.parse::<i64>().ok(),
            Value::Number(id) => id.as_i64().filter(|v| *v >= 0),
            _ => None,
        });
    let Some(id) = id else {
        return Ok(Some(10));
    };
    let statement = format!(
        "SELECT kinds.json AS kinds_json FROM kinds WHERE kinds.id = {id} \
         AND kinds.user_id = {user_id} AND kinds.kind = 'Subscription' LIMIT 1"
    );
    let row = sql
        .fetch_optional_row(RouteKey::None, &statement, vec![])
        .await?;
    let Some(row) = row else {
        return Ok(Some(10));
    };
    let document = row.get_required::<Json<Value>>("kinds_json")?.0;
    Ok(Some(spec_limit(&document["spec"])))
}

fn spec_limit(spec: &Value) -> i64 {
    if spec["preserveHistory"] == true {
        spec["historyMessageCount"]
            .as_i64()
            .unwrap_or(10)
            .clamp(0, 50)
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn windows_keep_disabled_history_empty_and_cap_invalid_stored_counts() {
        assert_eq!(spec_limit(&json!({"historyMessageCount": 10000})), 0);
        for (count, expected) in [(0, 0), (-1, 0), (20, 20), (10000, 50)] {
            assert_eq!(
                spec_limit(&json!({"preserveHistory":true,"historyMessageCount":count})),
                expected
            );
        }
        assert_eq!(spec_limit(&json!({"preserveHistory":true})), 10);
        assert!(!is_subscription(&json!({"metadata":{"labels":{}}})));
    }

    #[tokio::test]
    async fn scheduled_dispatch_reuses_the_loaded_window_without_leaking_into_retries() {
        use wegent_backend_test_support::mysql_rows::MysqlRows;
        use wegent_execution_preparation::subscription::scope;
        let fixture = MysqlRows::start_results(|_| panic!("unexpected subscription read")).await;
        let task = json!({"metadata":{"labels":{"subscriptionId":"123"}}});
        let mut sql = &fixture.mysql;
        for limit in [0, 7] {
            let actual = scope(
                HistoryLimit::Explicit(limit),
                fixture.mysql.clone(),
                1,
                String::new(),
                resolve_on(&mut sql, &task, 1, None, true),
            )
            .await
            .unwrap();
            assert_eq!(actual, Some(limit));
            assert_eq!(history_limit(), None);
        }
    }

    #[tokio::test]
    async fn detached_dispatch_without_a_limit_reads_the_owner_subscription() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
        use wegent_execution_preparation::subscription::scope;
        let fixture = MysqlRows::start_results(|query| {
            assert_eq!(query, "SELECT kinds.json AS kinds_json FROM kinds WHERE kinds.id = 123 AND kinds.user_id = 7 AND kinds.kind = 'Subscription' LIMIT 1");
            let row = vec![("kinds_json", Cell::Text(json!({"spec":{"preserveHistory":false}}).to_string()))];
            (row.clone(), vec![row])
        }).await;
        for id in [json!("123"), json!(123)] {
            let task = json!({"metadata":{"labels":{"subscriptionId":id}}});
            let mut sql = &fixture.mysql;
            let actual = scope(
                HistoryLimit::FromSubscription,
                fixture.mysql.clone(),
                7,
                String::new(),
                async {
                    assert_eq!(history_limit(), Some(HistoryLimit::FromSubscription));
                    resolve_on(&mut sql, &task, 7, None, true).await
                },
            )
            .await
            .unwrap();
            assert_eq!(actual, Some(0));
        }
        assert_eq!(fixture.queries().len(), 2);
        assert_eq!(history_limit(), None);
    }

    #[tokio::test]
    async fn retained_subscription_flag_bounds_legacy_tasks_without_type_labels() {
        use wegent_backend_test_support::mysql_rows::MysqlRows;

        let fixture = MysqlRows::start_results(|_| panic!("no configuration read expected")).await;
        let task = json!({"metadata":{"labels":{}}});
        let mut sql = &fixture.mysql;
        assert_eq!(
            resolve_on(&mut sql, &task, 7, None, false).await.unwrap(),
            None
        );
        assert_eq!(
            resolve_on(&mut sql, &task, 7, Some(10000), false)
                .await
                .unwrap(),
            Some(10000)
        );
        assert_eq!(
            resolve_on(&mut sql, &task, 7, None, true).await.unwrap(),
            Some(10)
        );
        assert_eq!(
            resolve_on(&mut sql, &task, 7, Some(10000), true)
                .await
                .unwrap(),
            Some(50)
        );
        assert_eq!(
            resolve_on(&mut sql, &task, 7, Some(0), true).await.unwrap(),
            Some(0)
        );
        assert!(fixture.queries().is_empty());
    }
}
