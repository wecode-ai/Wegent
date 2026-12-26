// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[allow(dead_code)]
#[path = "../../../tests/support/responses_mysql.rs"]
mod fixture;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL"]
async fn creation_response_survives_replica_lag() {
    let writer = fixture::Fixture::new().await;
    let reader = fixture::Fixture::new().await;
    for db in [&writer.mysql, &reader.mysql] {
        crate::assignments_fixture::seed(db).await;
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
    let started = tokio::sync::Barrier::new(2);
    let submit = async |pool: &brz_mysql::MysqlService, input: &Input, concurrent: bool| {
        let mut saved = pool
            .with_transaction(async |tx| {
                let user: UserRow = tx
                    .fetch_one(
                        wegent_identity::auth::USER_BY_NAME_QUERY,
                        ("assignment-e2e-7",),
                    )
                    .await?;
                if concurrent {
                    started.wait().await;
                }
                Box::pin(write_issue(
                    &state,
                    tx,
                    1001,
                    Arc::new(user),
                    input,
                    "open",
                    None,
                ))
                .await
            })
            .await
            .unwrap()
            .unwrap();
        response_body(&state, 1001, &mut saved.0).await.unwrap()
    };
    let input =
        Input::decode(json!({"title":"New issue","notify_assignee":false,"request_id":"lag-test"}))
            .unwrap();
    for _ in 0..2 {
        let response = submit(&writer.mysql, &input, false).await;
        assert_eq!(response.id, "TEST-1");
        assert_eq!(response.title, "New issue");
    }

    // Both transactions have a snapshot before either can insert the child.
    let child = Input::decode(json!({
        "title":"Child","notify_assignee":false,"request_id":"same-child","parent_id":"TEST-1"
    }))
    .unwrap();
    let second = crate::assignments_fixture::writer(&writer.mysql).await;
    let (first, replay) = tokio::join!(
        Box::pin(submit(&writer.mysql, &child, true)),
        Box::pin(submit(&second, &child, true))
    );
    assert_eq!(first.id, "TEST-2");
    assert_eq!(replay.id, first.id);
    assert_eq!(replay.parent_id.as_deref(), Some("TEST-1"));
    second.close().await;
    writer.close().await;
    reader.close().await;
}
