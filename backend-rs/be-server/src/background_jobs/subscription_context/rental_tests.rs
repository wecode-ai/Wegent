// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};

async fn reads(internal: Value, visibility: Option<&'static str>) -> Vec<String> {
    let rental = internal["is_rental"] == true;
    let fixture = MysqlRows::start_results(move |sql| {
        let (id, document) = if sql.contains("kinds.id = 12 ") {
            (12, json!({"_internal": internal}))
        } else if sql.contains("kinds.id = 34 ") && visibility.is_some() {
            (34, json!({"spec":{"visibility":visibility}}))
        } else {
            return (vec![("id", Cell::I64(1))], vec![]);
        };
        let row = vec![
            ("kinds_id", Cell::I64(id)),
            ("kinds_user_id", Cell::I64(8)),
            ("kinds_name", Cell::Text("job".into())),
            ("kinds_namespace", Cell::Text("default".into())),
            ("kinds_json", Cell::Text(document.to_string())),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let input: Execute =
        serde_json::from_value(json!({"subscription_id":12,"execution_id":56})).unwrap();
    let error = transaction_outcome::run(
        &fixture.mysql,
        async |tx| {
            load_inputs(tx, &input).await?;
            Ok(Completion::Commit(()))
        },
        || anyhow::anyhow!("transaction failed"),
    )
    .await
    .unwrap_err();
    assert_eq!(
        error.is::<Permanent>(),
        rental && visibility != Some("market")
    );
    fixture.queries()
}

#[tokio::test]
async fn only_rentals_read_the_market_source_before_execution() {
    let subscription = model::subscription_statement(true).replace('?', "12");
    let source = model::subscription_statement(true).replace('?', "34");
    let execution = "SELECT status,task_id,version,prompt,trigger_type,inbox_message_id FROM background_executions WHERE id=? AND subscription_id=? AND user_id=? FOR UPDATE".to_owned();
    assert_eq!(
        reads(json!({}), None).await,
        [subscription.clone(), execution.clone()]
    );
    let rental = json!({"is_rental":true,"source_subscription_id":34});
    assert_eq!(
        reads(rental.clone(), Some("market")).await,
        [subscription.clone(), source.clone(), execution]
    );
    for visibility in [None, Some("private")] {
        assert_eq!(
            reads(rental.clone(), visibility).await,
            [subscription.clone(), source.clone()]
        );
    }
    assert_eq!(reads(json!({"is_rental":true}), None).await, [subscription]);
}
