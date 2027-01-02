// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

#[tokio::test]
async fn unavailable_rental_skips_only_the_due_slot_without_creating_an_execution() {
    for (kind, visibility, edited) in [
        ("interval", None, false),
        ("interval", None, true),
        ("one_time", Some("private"), false),
        ("interval", Some("market"), false),
    ] {
        let fixture = MysqlRows::start_results_with_text_updates(move |sql| {
            if sql.starts_with("UPDATE") {
                return (vec![], vec![]);
            }
            let enabled = !(edited && sql.contains("FOR UPDATE"));
            let (id, doc) = if sql.contains("kinds.id = 12 ") {
                (12, json!({
                    "metadata":{"name":"job"},
                    "spec":{"displayName":"Demo","promptTemplate":"__rental_placeholder__",
                        "teamRef":{"name":"team"},"trigger":{"type":kind}},
                    "_internal":{"trigger_type":kind,"next_execution_time":"2001-01-01T00:00:00",
                        "enabled":enabled,"is_rental":true,"source_subscription_id":34,
                        "last_execution_time":"2000-01-01T00:00:00"}
                }))
            } else if sql.contains("kinds.id = 34 ") && visibility.is_some() {
                (34, json!({"spec":{"visibility":visibility,"promptTemplate":"Source prompt"}}))
            } else {
                return (vec![("id", Cell::I64(0))], vec![]);
            };
            let row = vec![
                ("kinds_id", Cell::I64(id)),
                ("kinds_user_id", Cell::I64(8)),
                ("kinds_name", Cell::Text("job".into())),
                ("kinds_namespace", Cell::Text("default".into())),
                ("kinds_json", Cell::Text(doc.to_string())),
            ];
            (row.clone(), vec![row])
        }).await;
        let mut scan = Scan {
            remaining: vec![page::Candidate::Reload(12)].into_iter(),
            ..Default::default()
        };
        let filter = page::Filter {
            now: Utc::now().naive_utc(),
            min_minutes: 15,
        };
        let step = transaction_outcome::run(
            &fixture.mysql,
            async |tx| scan.process_page(tx, filter, None).await,
            || anyhow::anyhow!("scan failed"),
        )
        .await
        .unwrap();
        let sql = fixture.requests();
        if edited {
            assert!(matches!(step, Step::Continue));
            assert!(sql.iter().any(|q| q.sql == "ROLLBACK"));
            assert!(
                !sql.iter()
                    .any(|q| q.sql.starts_with("UPDATE") || q.sql.starts_with("INSERT"))
            );
            continue;
        }
        assert!(sql.iter().any(|q| q.sql == "COMMIT"));
        if visibility == Some("market") {
            let Step::Dispatch(execution) = step else {
                panic!("expected a rental execution");
            };
            assert_eq!(execution.prompt, "Source prompt");
            continue;
        }
        assert!(matches!(step, Step::Continue));
        assert!(!sql.iter().any(|q| q.sql.starts_with("INSERT")));
        let saved = sql
            .iter()
            .find_map(|q| q.sql.strip_prefix("UPDATE kinds SET json='"))
            .unwrap();
        let doc: Value =
            serde_json::from_str(saved.split_once("', updated_at").unwrap().0).unwrap();
        let internal = &doc["_internal"];
        assert_eq!(internal["last_execution_time"], "2000-01-01T00:00:00");
        if kind == "interval" {
            assert_eq!(internal["enabled"], true);
            assert!(model::datetime(&internal["next_execution_time"]).unwrap() > filter.now);
        } else {
            assert_eq!(internal["enabled"], false);
            assert_eq!(doc["spec"]["enabled"], false);
            assert!(internal["next_execution_time"].is_null());
        }
    }
}
