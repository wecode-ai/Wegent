// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Adapt LoopNode writes to the connected MySQL schema.

use std::collections::{BTreeMap, BTreeSet};

use crate::loop_tasks::assignment_repository::LOOP_ITEMS_UNLABELED;
use brz_mysql::{MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::Value;
use wegent_backend_persistence::sql_support::quote_sql_literal;

pub fn json_literal(metadata: &Value) -> String {
    quote_sql_literal(&wegent_python_compat::py_json::python_dumps(metadata))
}

/// Resolve the original LoopNode null/sentinel adapter once per transaction.
pub struct LoopNodeSchema(BTreeSet<String>);

impl LoopNodeSchema {
    pub async fn load(tx: &mut impl MysqlTransaction) -> MysqlResult<Self> {
        let row: MysqlRow = tx.fetch_one("SHOW CREATE TABLE `loop_items`", ()).await?;
        let ddl: String = row.get_at(1)?;
        Ok(Self::from_ddl(&ddl))
    }

    fn from_ddl(ddl: &str) -> Self {
        let required = ddl
            .lines()
            .filter_map(|line| line.trim_start().strip_prefix('`')?.split_once('`'))
            .filter(|(_, definition)| {
                definition
                    .split(" COMMENT ")
                    .next()
                    .is_some_and(|constraints| constraints.contains(" NOT NULL"))
            })
            .map(|(column, _)| column.to_owned())
            .collect();
        Self(required)
    }

    pub fn unset(&self, name: &str, sentinel: &'static str) -> &'static str {
        if self.0.contains(name) {
            sentinel
        } else {
            "NULL"
        }
    }

    pub async fn insert(
        &self,
        tx: &mut impl MysqlTransaction,
        fields: BTreeMap<&str, String>,
    ) -> MysqlResult<()> {
        self.insert_many(tx, vec![fields]).await
    }

    pub async fn insert_many(
        &self,
        tx: &mut impl MysqlTransaction,
        rows: Vec<BTreeMap<&str, String>>,
    ) -> MysqlResult<()> {
        if !rows.is_empty() {
            tx.execute(self.insert_sql(rows), ()).await?;
        }
        Ok(())
    }

    pub async fn insert_missing(
        &self,
        tx: &mut impl MysqlTransaction,
        rows: Vec<BTreeMap<&str, String>>,
    ) -> MysqlResult<()> {
        if !rows.is_empty() {
            tx.execute(
                format!("{} ON DUPLICATE KEY UPDATE id=id", self.insert_sql(rows)),
                (),
            )
            .await?;
        }
        Ok(())
    }

    fn insert_sql(&self, rows: Vec<BTreeMap<&str, String>>) -> String {
        let columns: Vec<_> = LOOP_ITEMS_UNLABELED
            .split(", ")
            .map(|name| {
                name.trim()
                    .strip_prefix("loop_items.")
                    .expect("model column")
            })
            .collect();
        let values = rows
            .into_iter()
            .map(|mut row| {
                let fields = columns
                    .iter()
                    .map(|&name| {
                        row.remove(name)
                            .unwrap_or_else(|| self.default(name).into())
                    })
                    .collect::<Vec<_>>();
                format!("({})", fields.join(", "))
            })
            .collect::<Vec<_>>();
        format!(
            "INSERT INTO loop_items ({}) VALUES {}",
            columns.join(", "),
            values.join(",")
        )
    }

    fn default(&self, column: &str) -> &'static str {
        match column {
            "project_space" => "'default'",
            "description" | "assignee_agent_id" => "''",
            "next_item_number" | "version" => "1",
            "sort_order" => "0",
            "created_at" | "updated_at" => "now()",
            "created_by_user_id" | "updated_by_user_id" | "sequence_number"
            | "assignee_user_id" | "user_id" | "added_by_user_id" | "local_project_id"
            | "is_default" | "task_user_id" | "assignee_team_id" | "backend_task_id"
            | "linked_by_user_id" | "size_bytes" => self.unset(column, "0"),
            "start_at" | "due_at" | "linked_at" | "unlinked_at" | "completed_at"
            | "delivered_at" | "deleted_at" => self.unset(column, super::MYSQL_UNSET_DATETIME_SQL),
            "metadata" | "source_task_snapshot" => self.unset(column, "'{}'"),
            _ => self.unset(column, "''"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::LoopNodeSchema;

    #[test]
    fn multiple_comments_keep_insertion_order_and_schema_defaults() {
        let schema = LoopNodeSchema::from_ddl("");
        let sql = schema.insert_sql(
            ["cancel", "assign"]
                .map(|id| {
                    std::collections::BTreeMap::from([
                        ("id", format!("'{id}'")),
                        ("resource_type", "'comment'".into()),
                    ])
                })
                .into(),
        );
        assert!(sql.contains("VALUES ('cancel', 'comment', 'default'"));
        assert!(sql.contains("),('assign', 'comment', 'default'"));
        assert_eq!(sql.matches("now()").count(), 4);
    }

    #[test]
    fn respects_nullable_foreign_keys_and_legacy_timestamps() {
        let schema = LoopNodeSchema::from_ddl(
            "CREATE TABLE `loop_items` (\n  `assignee_team_id` int DEFAULT NULL,\n  `deleted_at` datetime NOT NULL,\n  `public_id` varchar(36) DEFAULT NULL COMMENT 'NOT NULL is not a constraint here'\n)",
        );
        assert_eq!(schema.default("assignee_team_id"), "NULL");
        assert_eq!(schema.default("deleted_at"), "'1970-01-01 00:00:01'");
        assert_eq!(schema.default("public_id"), "NULL");
        assert_eq!(schema.default("version"), "1");
    }
}
