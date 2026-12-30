// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The dispatcher binds a device under its registration lock. The status
//! handler rechecks the binding after commit before refreshing the parent.
use super::*;
use wegent_backend_persistence::sql_support::{StatementArg, render_source_text};
use wegent_task_store::task_store::TaskStore;
use wegent_task_store::task_store_edit::MessageEditTables;
use wegent_task_store::task_store_statements::{
    owner_matches_task_id_labeled_statement, subtask_by_id_labeled_refresh_statement,
    subtask_by_id_statement, task_projection,
};

#[derive(Clone, Copy)]
pub struct DeviceTurn {
    pub task: i64,
    pub assistant: i64,
    pub owner: i64,
}

impl DeviceTurn {
    fn owned_assistant(self, row: &MysqlRow) -> bool {
        subtask_column::<i64>(row, "id") == Some(self.assistant)
            && subtask_column::<i64>(row, "task_id") == Some(self.task)
            && subtask_column::<i64>(row, "user_id") == Some(self.owner)
            && subtask_column::<String>(row, "role").as_deref() == Some("ASSISTANT")
    }

    async fn read(
        self,
        tx: &mut impl MysqlTransaction,
        table: &str,
        lock: bool,
    ) -> MysqlResult<Option<MysqlRow>> {
        let sql = if lock {
            format!(
                "{} FOR UPDATE",
                subtask_by_id_labeled_refresh_statement(table)
            )
        } else {
            subtask_by_id_statement(table)
        };
        let row: Option<MysqlRow> = tx
            .fetch_optional(sql.replace('?', &self.assistant.to_string()), ())
            .await?;
        Ok(row.filter(|row| self.owned_assistant(row)))
    }

    /// The caller holds the device owner lock and checked the live registration.
    pub async fn bind(
        self,
        tx: &mut impl MysqlTransaction,
        tables: &MessageEditTables,
        route: &str,
    ) -> MysqlResult<bool> {
        let t = &tables.tasks;
        let s = &tables.subtasks;
        let task: Option<MysqlRow> = tx
            .fetch_optional(
                format!(
                    "SELECT {} FROM {t} WHERE {t}.id = {} AND {t}.user_id = {} FOR UPDATE",
                    task_projection(t),
                    self.task,
                    self.owner
                ),
                (),
            )
            .await?;
        if !task.as_ref().is_some_and(|row| {
            sql::is_active_task(row) && task_column::<i64>(row, "user_id") == Some(self.owner)
        }) {
            return Ok(false);
        }
        // The basic lookup identifies the parent before the owner guard and
        // locked refresh. A concurrent cancellation must win over dispatch.
        if self.read(tx, s, false).await?.is_none() {
            return Ok(false);
        }
        let guard = render_source_text(
            &owner_matches_task_id_labeled_statement(t),
            &[StatementArg::Int(self.task), StatementArg::Int(self.owner)],
        )?;
        if tx.fetch_optional::<_, _, (i64,)>(guard, ()).await? != Some((self.task,)) {
            return Ok(false);
        }
        let Some(row) = self.read(tx, s, true).await? else {
            return Ok(false);
        };
        let Some(status) = subtask_column::<String>(&row, "status")
            .filter(|v| matches!(v.as_str(), "PENDING" | "RUNNING"))
        else {
            return Ok(false);
        };
        let now = chrono::Local::now();
        let statement = render_source_text(
            &format!(
                "UPDATE {s} SET executor_namespace=?, executor_name=?, executor_deleted_at=0, status=?, updated_at=? WHERE {s}.id = ? AND {s}.status IN (?)"
            ),
            &[
                StatementArg::Str(format!("user-{}", self.owner)),
                StatementArg::Str(format!("device-{route}")),
                StatementArg::Str("RUNNING".into()),
                StatementArg::Str(local_datetime(now)),
                StatementArg::Int(self.assistant),
                StatementArg::Str(status),
            ],
        )?;
        Ok(tx.execute(statement, ()).await?.rows_affected == 1)
    }

    async fn confirm(
        self,
        tx: &mut impl MysqlTransaction,
        s: &str,
        route: &str,
    ) -> MysqlResult<bool> {
        let Some(row) = self.read(tx, s, false).await? else {
            return Ok(false);
        };
        if subtask_column::<String>(&row, "status").as_deref() != Some("RUNNING")
            || subtask_column::<String>(&row, "executor_name") != Some(format!("device-{route}"))
            || subtask_column::<String>(&row, "executor_namespace")
                != Some(format!("user-{}", self.owner))
        {
            return Ok(false);
        }
        let now = chrono::Local::now();
        let statement = format!(
            "UPDATE {s} SET status='RUNNING', updated_at='{}' WHERE {s}.id = {} AND {s}.status IN ('RUNNING')",
            local_datetime(now),
            self.assistant
        );
        Ok(tx.execute(statement, ()).await?.rows_affected == 1)
    }

    pub async fn mark_running(
        self,
        mysql: &impl Mysql,
        store: &dyn TaskStore,
        tables: &MessageEditTables,
        route: &str,
    ) -> MysqlResult<bool> {
        if !mysql
            .with_transaction(async |tx| self.confirm(tx, &tables.subtasks, route).await)
            .await?
        {
            return Ok(false);
        }
        mysql
            .with_transaction(async |tx| {
                super::persist_running::refresh_parent(
                    tx,
                    &tables.tasks,
                    &tables.subtasks,
                    self.task,
                    self.assistant,
                    self.owner,
                    store.task_lookup(self.task),
                )
                .await
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
    use wegent_task_store::task_store_edit::MessageEditOwnership;

    const TURN: DeviceTurn = DeviceTurn {
        task: 42,
        assistant: 11,
        owner: 7,
    };

    fn tables() -> MessageEditTables {
        MessageEditTables {
            tasks: "tasks_0007".into(),
            subtasks: "subtasks_0007".into(),
            ownership: MessageEditOwnership::OwnershipProbe,
        }
    }

    async fn fixture(locked_status: &'static str, assistant_task_id: i64) -> MysqlRows {
        MysqlRows::start_results_with_text_updates(move |sql| {
            if sql.starts_with("UPDATE ") {
                return (vec![], vec![vec![]]);
            }
            let row = if sql.contains("FROM tasks_0007") {
                if sql.contains("FOR UPDATE") {
                    vec![
                        ("id", Cell::I64(42)),
                        ("user_id", Cell::I64(7)),
                        ("kind", Cell::Text("Task".into())),
                        ("name", Cell::Null),
                        ("namespace", Cell::Null),
                        ("json", Cell::Null),
                        ("is_active", Cell::I64(1)),
                    ]
                } else {
                    vec![("id", Cell::I64(42))]
                }
            } else {
                let status = if sql.contains("FOR UPDATE") {
                    locked_status
                } else {
                    "RUNNING"
                };
                let mut row = vec![("unused", Cell::Null); 16];
                for (name, value) in [
                    ("id", Cell::I64(11)),
                    ("task_id", Cell::I64(assistant_task_id)),
                    ("user_id", Cell::I64(7)),
                    ("role", Cell::Text("ASSISTANT".into())),
                    ("status", Cell::Text(status.into())),
                    ("executor_namespace", Cell::Text("user-7".into())),
                    ("executor_name", Cell::Text("device-local".into())),
                ] {
                    row[subtask_column_index(name).unwrap()] = (name, value);
                }
                row
            };
            (row.clone(), vec![row])
        })
        .await
    }

    #[tokio::test]
    async fn binding_locks_task_then_rechecks_owner_and_current_assistant() {
        let db = fixture("PENDING", TURN.task).await;
        let tables = tables();
        assert!(
            db.mysql
                .with_transaction(async |tx| TURN.bind(tx, &tables, "local").await)
                .await
                .unwrap()
        );
        assert!(
            db.mysql
                .with_transaction(async |tx| TURN.confirm(tx, &tables.subtasks, "local").await)
                .await
                .unwrap()
        );
        let reads = db.queries();
        assert_eq!(reads.len(), 7);
        assert!(reads[0].ends_with("tasks_0007.user_id = 7 FOR UPDATE"));
        assert!(reads[1].contains("LIMIT 1"));
        assert!(reads[2].contains("tasks_0007.user_id = 7"));
        assert!(reads[3].ends_with("subtasks_0007.id = 11 FOR UPDATE"));
        assert!(reads[4].contains("executor_namespace='user-7', executor_name='device-local', executor_deleted_at=0, status='RUNNING'"));
        assert!(reads[4].ends_with("status IN ('PENDING')"));
        assert!(reads[6].ends_with("status IN ('RUNNING')"));
    }

    #[tokio::test]
    async fn cancellation_or_foreign_binding_prevents_delivery() {
        let pending = fixture("PENDING", 99).await;
        assert!(
            !pending
                .mysql
                .with_transaction(async |tx| TURN.bind(tx, &tables(), "local").await)
                .await
                .unwrap()
        );
        assert!(!pending.queries().iter().any(|q| q.starts_with("UPDATE ")));
        let db = fixture("CANCELLED", TURN.task).await;
        let tables = tables();
        assert!(
            !db.mysql
                .with_transaction(async |tx| TURN.bind(tx, &tables, "local").await)
                .await
                .unwrap()
        );
        assert!(
            !db.mysql
                .with_transaction(async |tx| TURN.confirm(tx, &tables.subtasks, "foreign").await)
                .await
                .unwrap()
        );
        assert!(!db.queries().iter().any(|q| q.starts_with("UPDATE ")));
    }
}
