// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[allow(dead_code)]
#[path = "../../../tests/support/assignments_fixture.rs"]
mod data;
#[allow(dead_code)]
#[path = "../../../tests/support/responses_mysql.rs"]
mod fixture;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL"]
async fn creation_response_survives_replica_lag() {
    let writer = fixture::Fixture::new().await;
    let reader = fixture::Fixture::new().await;
    for db in [&writer.mysql, &reader.mysql] {
        data::seed(db).await;
        db.execute(
            include_str!("../../../tests/fixtures/issue_executions.sql"),
            (),
        )
        .await
        .unwrap();
        db.execute("UPDATE loop_items SET project_key='TEST', next_item_number=1, name='Board' WHERE id='1001'", ()).await.unwrap();
    }
    // The reader has the project and permissions but never receives the issue.
    let state = crate::app_test_support::app(reader.mysql.clone());
    for _ in 0..2 {
        let user: UserRow = writer
            .mysql
            .fetch_one(
                wegent_identity::auth::USER_BY_NAME_QUERY,
                ("assignment-e2e-7",),
            )
            .await
            .unwrap();
        let input = Input::decode(
            json!({"title":"New issue","notify_assignee":false,"request_id":"lag-test"}),
        )
        .unwrap();
        let mut saved = writer
            .mysql
            .with_transaction(async |tx| {
                write_issue(&state, tx, 1001, Arc::new(user), &input, "open", None).await
            })
            .await
            .unwrap()
            .unwrap();
        let response = response_body(&state, 1001, &mut saved.0).await.unwrap();
        assert_eq!(response.id, "TEST-1");
        assert_eq!(response.title, "New issue");
    }
    writer.close().await;
    reader.close().await;
}
