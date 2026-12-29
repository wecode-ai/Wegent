// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Candidate scans and row claims shared by the periodic project workers.

use super::Node;
use anyhow::{Result, anyhow};
use brz_mysql::{
    FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlService, MysqlTransaction,
    MysqlTransactionService,
};
use chrono::{NaiveDateTime, Timelike};
use serde_json::json;
use wegent_backend_persistence::{
    project_projection::LOOP_ITEMS_COLUMNS,
    sql_support::quote_sql_literal,
    transaction_outcome::{self, Completion},
};

pub const LIVE: &str = "(loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";
pub const UNSET_DUE: &str = "(loop_items.due_at IS NULL OR loop_items.due_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";

/// Python datetime and PyMySQL omit the fractional part only at a whole second.
pub fn timestamp(at: NaiveDateTime) -> String {
    let format = if at.nanosecond() < 1000 {
        "%Y-%m-%d %H:%M:%S"
    } else {
        "%Y-%m-%d %H:%M:%S%.6f"
    };
    at.format(format).to_string()
}

fn unset(at: Option<NaiveDateTime>) -> bool {
    at.is_none_or(|at| {
        let utc = at.and_utc();
        matches!(utc.timestamp(), 0 | 1) && utc.timestamp_subsec_nanos() == 0
    })
}

#[derive(Clone, Copy)]
pub enum Candidates {
    Hooks,
    Rules,
}

impl Candidates {
    fn ids_sql(self, now: NaiveDateTime) -> String {
        let (status, due, kind, suffix) = match self {
            Self::Hooks => (
                "active",
                format!("NOT {UNSET_DUE}"),
                "incoming_hook",
                " ORDER BY loop_items.due_at ASC \n LIMIT 100",
            ),
            Self::Rules => (
                "enabled",
                "loop_items.due_at IS NOT NULL".to_owned(),
                "automation_rule",
                "",
            ),
        };
        format!(
            "SELECT loop_items.id AS loop_items_id \n\
             FROM loop_items INNER JOIN loop_items AS loop_items_1 ON loop_items_1.id = loop_items.cloud_project_id AND loop_items_1.resource_type IN ('project') \n\
             WHERE loop_items_1.status = 'active' AND loop_items.status = '{status}' AND {due} \
             AND loop_items.due_at <= '{}' AND {LIVE} AND loop_items.resource_type IN ('{kind}'){suffix}",
            timestamp(now)
        )
    }

    fn lock_sql(self, id: &str) -> String {
        let kind = match self {
            Self::Hooks => "incoming_hook",
            Self::Rules => "automation_rule",
        };
        format!(
            "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
                 WHERE loop_items.id = {} AND loop_items.resource_type IN ('{kind}') FOR UPDATE SKIP LOCKED",
            quote_sql_literal(id)
        )
    }

    fn eligible(self, item: &LockedItem, now: NaiveDateTime) -> bool {
        let node = &item.node;
        unset(item.deleted_at)
            && node.due_at.is_some_and(|at| at <= now)
            && match self {
                Self::Hooks => node.status == "active" && !unset(node.due_at),
                Self::Rules => {
                    node.status == "enabled" && node.metadata.0["trigger_type"] == "schedule"
                }
            }
    }
}

/// Keep the initial scan and skipped locks in the same transaction. A write
/// ends that transaction before any external dispatch. Resume with the original
/// candidate order and cutoff, without re-reading the candidate list.
pub struct DueScan {
    kind: Candidates,
    now: NaiveDateTime,
    remaining: Option<std::vec::IntoIter<String>>,
}

impl DueScan {
    pub fn new(kind: Candidates, now: NaiveDateTime) -> Self {
        Self {
            kind,
            now,
            remaining: None,
        }
    }

    pub async fn claim<T: Send, F>(&mut self, mysql: &MysqlService, write: F) -> Result<Option<T>>
    where
        F: for<'a> AsyncFnOnce(&'a mut MysqlTransactionService, Node) -> Result<T> + Send,
    {
        if self.remaining.as_ref().is_some_and(|ids| ids.len() == 0) {
            return Ok(None);
        }
        transaction_outcome::run(
            mysql,
            async |tx| {
                let ids = match &mut self.remaining {
                    Some(ids) => ids,
                    None => {
                        let ids: Vec<String> =
                            tx.fetch_all(self.kind.ids_sql(self.now), ()).await?;
                        self.remaining.insert(ids.into_iter())
                    }
                };
                for id in ids {
                    let row: Option<LockedItem> =
                        tx.fetch_optional(self.kind.lock_sql(&id), ()).await?;
                    if let Some(item) = row
                        && self.kind.eligible(&item, self.now)
                    {
                        return Ok(Completion::Commit(Some(write(tx, item.node).await?)));
                    }
                }
                Ok(Completion::Rollback(None))
            },
            || anyhow!("project candidate transaction failed"),
        )
        .await
    }
}

/// Decode SQLAlchemy's labelled projection with the same NULL defaults as
/// project_store::COLUMNS. The deletion flag is needed for the locked recheck.
pub struct LockedItem {
    pub node: Node,
    deleted_at: Option<NaiveDateTime>,
}

impl FromMysqlRow for LockedItem {
    fn from_mysql_row(row: MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            deleted_at: row.get("loop_items_deleted_at")?,
            node: Node {
                id: row.get_required("loop_items_id")?,
                resource_type: row.get_required("loop_items_resource_type")?,
                cloud_project_id: row.get("loop_items_cloud_project_id")?.unwrap_or_default(),
                parent_id: row.get("loop_items_parent_id")?.unwrap_or_default(),
                loop_item_id: row.get("loop_items_loop_item_id")?.unwrap_or_default(),
                name: row.get("loop_items_name")?.unwrap_or_default(),
                project_key: row.get("loop_items_project_key")?.unwrap_or_default(),
                next_item_number: row.get("loop_items_next_item_number")?.unwrap_or(1),
                local_project_id: row.get("loop_items_local_project_id")?.unwrap_or_default(),
                assignee_user_id: row.get("loop_items_assignee_user_id")?.unwrap_or_default(),
                assignee_team_id: row.get("loop_items_assignee_team_id")?.unwrap_or_default(),
                priority: row.get("loop_items_priority")?.unwrap_or_default(),
                title: row.get("loop_items_title")?.unwrap_or_default(),
                description: row.get("loop_items_description")?.unwrap_or_default(),
                status: row.get("loop_items_status")?.unwrap_or_default(),
                source: row.get("loop_items_source")?.unwrap_or_default(),
                created_by_user_id: row
                    .get("loop_items_created_by_user_id")?
                    .unwrap_or_default(),
                user_id: row.get("loop_items_user_id")?.unwrap_or_default(),
                task_user_id: row.get("loop_items_task_user_id")?.unwrap_or_default(),
                task_id: row.get("loop_items_task_id")?.unwrap_or_default(),
                task_title: row.get("loop_items_task_title")?.unwrap_or_default(),
                device_id: row.get("loop_items_device_id")?.unwrap_or_default(),
                backend_task_id: row.get("loop_items_backend_task_id")?.unwrap_or_default(),
                assignee_agent_id: row.get("loop_items_assignee_agent_id")?.unwrap_or_default(),
                metadata: row
                    .get("loop_items_metadata")?
                    .unwrap_or_else(|| Json(json!({}))),
                due_at: row.get("loop_items_due_at")?,
                version: row.get("loop_items_version")?.unwrap_or(1),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value};

    fn cutoff() -> NaiveDateTime {
        "2027-01-02T03:04:05.123000".parse().unwrap()
    }

    fn item(id: &str, scheduled: bool) -> Row {
        LOOP_ITEMS_COLUMNS
            .split(", ")
            .map(|column| {
                let alias = column.split_once(" AS ").unwrap().1;
                let value = match alias {
                    "loop_items_id" => Value::Text(id.to_owned()),
                    "loop_items_resource_type" => Value::Text("automation_rule".into()),
                    "loop_items_status" => Value::Text("enabled".into()),
                    "loop_items_metadata" if scheduled => {
                        Value::Text(r#"{"trigger_type":"schedule"}"#.into())
                    }
                    "loop_items_version" => Value::I32(1),
                    "loop_items_due_at" => Value::DateTime,
                    _ => Value::Null,
                };
                (alias, value)
            })
            .collect()
    }

    #[tokio::test]
    async fn scan_keeps_skipped_locks_until_a_write_and_resumes_without_rescanning() {
        let fixture = MysqlRows::start_results(|sql| {
            if sql.contains("INNER JOIN") {
                let ids: Vec<Row> = ["one", "two", "three"]
                    .into_iter()
                    .map(|id| vec![("loop_items_id", Value::Text(id.to_owned()))])
                    .collect();
                return (ids[0].clone(), ids);
            }
            let id = sql
                .split("loop_items.id = '")
                .nth(1)
                .unwrap()
                .split_once('\'')
                .unwrap()
                .0;
            let row = item(id, id == "two");
            (row.clone(), vec![row])
        })
        .await;
        let mut scan = DueScan::new(Candidates::Rules, cutoff());
        let first = scan
            .claim(&fixture.mysql, async |_, rule| Ok(rule.id))
            .await
            .unwrap();
        assert_eq!(first.as_deref(), Some("two"));
        let rest = scan
            .claim(&fixture.mysql, async |_, rule| Ok(rule.id))
            .await
            .unwrap();
        assert!(rest.is_none());
        let sql = fixture.queries();
        assert_eq!(sql.len(), 4);
        assert!(sql[0].contains(
            "loop_items.due_at IS NOT NULL AND loop_items.due_at <= '2027-01-02 03:04:05.123000'"
        ));
        for (lock, id) in sql[1..].iter().zip(["one", "two", "three"]) {
            assert!(lock.ends_with(&format!("WHERE loop_items.id = '{id}' AND loop_items.resource_type IN ('automation_rule') FOR UPDATE SKIP LOCKED")));
        }
        let boundaries: Vec<_> = fixture
            .requests()
            .into_iter()
            .map(|r| r.sql)
            .filter(|s| matches!(s.as_str(), "BEGIN" | "COMMIT" | "ROLLBACK"))
            .collect();
        assert_eq!(boundaries, ["BEGIN", "COMMIT", "BEGIN", "ROLLBACK"]);
    }

    #[test]
    fn hook_scan_excludes_both_unset_values_and_limits_by_due_time() {
        let sql = Candidates::Hooks.ids_sql(cutoff());
        assert!(sql.contains("NOT (loop_items.due_at IS NULL OR loop_items.due_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))"));
        assert!(sql.ends_with("IN ('incoming_hook') ORDER BY loop_items.due_at ASC \n LIMIT 100"));
        assert!(
            Candidates::Hooks
                .lock_sql("a'b")
                .contains("loop_items.id = 'a\\'b'")
        );
    }
}
