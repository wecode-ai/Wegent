// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Column};

#[tokio::test]
async fn empty_claim_keeps_the_snapshot_until_response_reads_finish() {
    let db =
        MysqlRows::start_results(|_| (vec![("id", Column::Text("event".into()))], vec![])).await;
    transaction_outcome::run(
        &db.mysql,
        async |tx| {
            assert!(matches!(
                claim_on(tx, "event").await?,
                Completion::Rollback(None)
            ));
            let _: Option<brz_mysql::MysqlRow> =
                tx.fetch_optional("SELECT id FROM loop_items", ()).await?;
            Ok(Completion::Rollback(()))
        },
        || anyhow::anyhow!("claim failed"),
    )
    .await
    .unwrap();
    let sql = db.requests().into_iter().map(|q| q.sql).collect::<Vec<_>>();
    assert!(sql.iter().any(|s| s.ends_with("FOR UPDATE")));
    assert_eq!(sql[sql.len() - 2], "SELECT id FROM loop_items");
    assert_eq!(sql.last().map(String::as_str), Some("ROLLBACK"));
    assert!(
        !sql.iter()
            .any(|s| s.starts_with("UPDATE ") || s == "COMMIT")
    );
}
