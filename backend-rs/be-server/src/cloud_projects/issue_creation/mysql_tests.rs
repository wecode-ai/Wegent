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
    // A concurrent write to the parent must not invalidate an idempotent creation.
    let (locked, ready) = tokio::sync::oneshot::channel();
    let hold_parent = second.with_transaction(async |tx| {
        tx.execute("UPDATE loop_items SET description='Edited' WHERE id='TEST-1'", ()).await?;
        locked.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            #[derive(brz_mysql::FromMysqlRow)]
            struct Count { n: i64 }
            loop {
                let waiters: Count = tx.fetch_one(
                    "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
                     JOIN performance_schema.data_locks b ON b.ENGINE_LOCK_ID=w.BLOCKING_ENGINE_LOCK_ID
                     WHERE b.OBJECT_SCHEMA=DATABASE() AND b.OBJECT_NAME='loop_items'",
                    (),
                ).await?;
                if waiters.n > 0 { return Ok::<_, brz_mysql::MysqlError>(()); }
                tokio::task::yield_now().await;
            }
        }).await.expect("Child creation did not wait for the parent row")
    });
    let retry = async {
        ready.await.unwrap();
        submit(&writer.mysql, &child, false).await
    };
    let (released, recovered) = tokio::join!(Box::pin(hold_parent), Box::pin(retry));
    released.unwrap();
    assert_eq!(recovered.id, first.id);
    second.close().await;
    writer.close().await;
    reader.close().await;
}
