//! Store-owned global scans and conditional writes used by background maintenance.

use async_trait::async_trait;
use brz_mysql::{Mysql, MysqlResult, MysqlRow};
use chrono::NaiveDateTime;

use crate::request_sql::RequestSql;
use crate::task_store::{DefaultTaskStore, TaskStore};
use crate::task_store_statements::{SUBTASK_COLUMNS, SUBTASKS_TABLE};

#[derive(Clone, Debug)]
pub enum MaintenanceScan {
    RunningDevices,
    RunningSince {
        created_after: NaiveDateTime,
    },
    CursorRecent {
        created_after: NaiveDateTime,
    },
    CursorLatest,
    RuntimeExecutors,
    CompletionCleanup {
        last_id: i64,
        through_id: i64,
        limit: usize,
    },
    CleanupPrimary {
        last_id: i64,
        cutoff: NaiveDateTime,
        limit: usize,
    },
    CleanupLookback {
        after: NaiveDateTime,
        cutoff: NaiveDateTime,
        limit: usize,
    },
}

#[async_trait]
pub trait TaskStoreMaintenance: Send + Sync {
    async fn scan_recent_group_chats(&self, since: NaiveDateTime) -> MysqlResult<Vec<MysqlRow>>;
    async fn scan_maintenance_subtasks(&self, scan: &MaintenanceScan)
    -> MysqlResult<Vec<MysqlRow>>;

    /// Compare the running status and owner before failing a device attempt.
    async fn mark_device_subtask_failed(
        &self,
        task_id: i64,
        subtask_id: i64,
        owner_id: i64,
        at: NaiveDateTime,
    ) -> MysqlResult<bool>;

    async fn save_task_archive(
        &self,
        task_id: i64,
        owner_id: i64,
        archive: &str,
        at: NaiveDateTime,
    ) -> MysqlResult<bool>;

    async fn reserve_sandbox_archive(
        &self,
        task_id: i64,
        owner_id: i64,
        generation: &str,
    ) -> MysqlResult<bool>;

    async fn finish_sandbox_archive(
        &self,
        task_id: i64,
        owner_id: i64,
        generation: &str,
        archive: Option<&str>,
        at: NaiveDateTime,
    ) -> MysqlResult<bool>;

    /// Persist the archive document on the caller's write transaction.
    async fn update_archive_task_json_on(
        &self,
        sql: &mut dyn RequestSql,
        task_id: i64,
        owner_id: i64,
        json: &str,
        updated_at: &str,
    ) -> MysqlResult<()>;

    async fn mark_maintenance_executor_deleted(
        &self,
        task_id: i64,
        owner_id: i64,
        subtask_ids: &[i64],
    ) -> MysqlResult<()>;
}

pub async fn scan_group_chats_table<M: Mysql>(
    mysql: &M,
    table: &str,
    since: NaiveDateTime,
) -> MysqlResult<Vec<MysqlRow>> {
    mysql.fetch_all(format!("SELECT id,user_id,kind,name,namespace,json,is_active,created_at,updated_at,project_id,client_origin,is_group_chat FROM `{table}` WHERE kind='Task' AND is_active=1 AND (is_group_chat=true OR JSON_EXTRACT(json,'$.spec.is_group_chat')=true) AND updated_at>=?"), (since,)).await
}

pub fn maintenance_statement(table: &str, scan: &MaintenanceScan) -> String {
    if let MaintenanceScan::CompletionCleanup { limit, .. } = scan {
        // Physical task/subtask shards share their suffix. A base table uses
        // the store's base task table; shard scans pass the corresponding
        // physical subtask table, preserving that same pairing.
        let tasks = table
            .strip_prefix("subtasks")
            .map(|suffix| format!("tasks{suffix}"))
            .expect("completion cleanup requires a paired physical subtask table");
        return completion_cleanup_statement(&tasks, table, *limit);
    }
    let condition = match scan {
        MaintenanceScan::RunningDevices => "status = 'RUNNING' AND executor_name LIKE 'device-%'".to_owned(),
        MaintenanceScan::RunningSince { .. } => "status = 'RUNNING' AND created_at >= ?".to_owned(),
        MaintenanceScan::CursorRecent { .. } => "created_at >= ? ORDER BY created_at, id LIMIT 1".to_owned(),
        MaintenanceScan::CursorLatest => "1 = 1 ORDER BY id DESC LIMIT 1".to_owned(),
        MaintenanceScan::RuntimeExecutors => "executor_name IS NOT NULL AND executor_name != '' AND executor_deleted_at = false ORDER BY updated_at, id".to_owned(),
        MaintenanceScan::CompletionCleanup { limit, .. } => format!("id > ? AND role='ASSISTANT' AND status IN ('COMPLETED','FAILED','CANCELLED') AND executor_deleted_at=false ORDER BY id LIMIT {limit}"),
        MaintenanceScan::CleanupPrimary { limit, .. } => format!("id > ? AND created_at <= ? ORDER BY id LIMIT {limit}"),
        MaintenanceScan::CleanupLookback { limit, .. } => format!("status IN ('PENDING', 'COMPLETED', 'FAILED', 'CANCELLED') AND created_at > ? AND created_at <= ? AND executor_name IS NOT NULL AND executor_name != '' AND executor_deleted_at = false ORDER BY created_at, id LIMIT {limit}"),
    };
    let projection = if matches!(
        scan,
        MaintenanceScan::RuntimeExecutors
            | MaintenanceScan::CompletionCleanup { .. }
            | MaintenanceScan::CleanupPrimary { .. }
            | MaintenanceScan::CleanupLookback { .. }
            | MaintenanceScan::CursorRecent { .. }
            | MaintenanceScan::CursorLatest
    ) {
        "id, task_id, status, executor_name, executor_namespace, executor_deleted_at, updated_at, created_at"
    } else {
        SUBTASK_COLUMNS
    };
    format!("SELECT {projection} FROM `{table}` WHERE {condition}")
}

/// Select only cleanup-owned terminal references, including sandbox-only rows.
/// The owner join is required even when task IDs match across physical shards.
pub fn completion_cleanup_statement(tasks: &str, subtasks: &str, limit: usize) -> String {
    format!(
        "SELECT s.id,s.task_id,s.status,s.executor_name,s.executor_namespace,s.executor_deleted_at,s.updated_at,s.created_at \
        FROM `{subtasks}` s JOIN `{tasks}` t ON t.id=s.task_id AND t.user_id=s.user_id \
        WHERE s.id>? AND s.id<=? AND s.role='ASSISTANT' AND s.status IN ('COMPLETED','FAILED','CANCELLED') \
        AND s.executor_deleted_at=false AND t.kind='Task' AND t.is_active IN (1,2) \
        AND (JSON_UNQUOTE(JSON_EXTRACT(t.json,'$.metadata.labels.type'))='subscription' \
            OR JSON_UNQUOTE(JSON_EXTRACT(t.json,'$.metadata.labels.autoDeleteExecutor'))='true') \
        ORDER BY s.id LIMIT {limit}"
    )
}

pub async fn scan_table<M: Mysql>(
    mysql: &M,
    table: &str,
    scan: &MaintenanceScan,
) -> MysqlResult<Vec<MysqlRow>> {
    let statement = maintenance_statement(table, scan);
    match scan {
        MaintenanceScan::RunningDevices
        | MaintenanceScan::RuntimeExecutors
        | MaintenanceScan::CursorLatest => mysql.fetch_all(statement, ()).await,
        MaintenanceScan::RunningSince { created_after }
        | MaintenanceScan::CursorRecent { created_after } => {
            mysql.fetch_all(statement, (*created_after,)).await
        }
        MaintenanceScan::CleanupPrimary {
            last_id, cutoff, ..
        } => mysql.fetch_all(statement, (*last_id, *cutoff)).await,
        MaintenanceScan::CompletionCleanup {
            last_id,
            through_id,
            ..
        } => mysql.fetch_all(statement, (*last_id, *through_id)).await,
        MaintenanceScan::CleanupLookback { after, cutoff, .. } => {
            mysql.fetch_all(statement, (*after, *cutoff)).await
        }
    }
}

/// Shard scans select a bounded page per table and merge by the source ordering.
pub fn order_scan(rows: &mut Vec<MysqlRow>, scan: &MaintenanceScan) -> MysqlResult<()> {
    let (time_column, limit) = match scan {
        MaintenanceScan::CleanupPrimary { limit, .. }
        | MaintenanceScan::CompletionCleanup { limit, .. } => (None, Some(*limit)),
        MaintenanceScan::CleanupLookback { limit, .. } => (Some("created_at"), Some(*limit)),
        MaintenanceScan::RuntimeExecutors => (Some("updated_at"), None),
        MaintenanceScan::CursorRecent { .. } => (Some("created_at"), Some(1)),
        MaintenanceScan::CursorLatest => {
            let mut keyed = rows
                .drain(..)
                .map(|row| row.get_required::<i64>("id").map(|id| (id, row)))
                .collect::<MysqlResult<Vec<_>>>()?;
            keyed.sort_by_key(|(id, _)| std::cmp::Reverse(*id));
            rows.extend(keyed.into_iter().take(1).map(|(_, row)| row));
            return Ok(());
        }
        _ => return Ok(()),
    };
    let mut keyed = Vec::with_capacity(rows.len());
    for row in rows.drain(..) {
        let id = row.get_required::<i64>("id")?;
        let time = time_column
            .map(|column| row.get_required::<NaiveDateTime>(column))
            .transpose()?;
        keyed.push(((time, id), row));
    }
    keyed.sort_by_key(|(key, _)| *key);
    if let Some(limit) = limit {
        keyed.truncate(limit);
    }
    rows.extend(keyed.into_iter().map(|(_, row)| row));
    Ok(())
}

pub async fn mark_device_failed<M: Mysql>(
    mysql: &M,
    table: &str,
    subtask_id: i64,
    owner_id: i64,
    at: NaiveDateTime,
) -> MysqlResult<bool> {
    let statement = format!(
        "UPDATE `{table}` SET status = 'FAILED', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'RUNNING'"
    );
    let result = mysql
        .execute(
            statement,
            (
                "Device connection lost (heartbeat timeout)",
                at,
                at,
                subtask_id,
                owner_id,
            ),
        )
        .await?;
    Ok(result.rows_affected > 0)
}

pub async fn save_archive<M: Mysql>(
    mysql: &M,
    table: &str,
    task_id: i64,
    owner_id: i64,
    archive: &str,
    at: NaiveDateTime,
) -> MysqlResult<bool> {
    // A missing status is initialized, but an explicit null or scalar is
    // invalid and must not be silently replaced by an archive object.
    let sql = format!(
        "UPDATE `{table}` SET json = JSON_SET(json, '$.status',
            JSON_SET(COALESCE(JSON_EXTRACT(json, '$.status'), JSON_OBJECT()),
                     '$.archive', CAST(? AS JSON))), updated_at = ?
         WHERE id = ? AND user_id = ? AND JSON_TYPE(json) = 'OBJECT'
           AND (JSON_EXTRACT(json, '$.status') IS NULL
                OR JSON_TYPE(JSON_EXTRACT(json, '$.status')) = 'OBJECT')"
    );
    Ok(mysql
        .execute(sql, (archive, at, task_id, owner_id))
        .await?
        .rows_affected
        > 0)
}

pub async fn reserve_archive_generation<M: Mysql>(
    mysql: &M,
    table: &str,
    task_id: i64,
    owner_id: i64,
    generation: &str,
) -> MysqlResult<bool> {
    let sql = format!(
        "UPDATE `{table}` SET json = JSON_SET(json, '$.sandboxArchiveGeneration', ?)
         WHERE id = ? AND user_id = ? AND is_active IN (1, 2) AND JSON_TYPE(json) = 'OBJECT'"
    );
    Ok(mysql
        .execute(sql, (generation, task_id, owner_id))
        .await?
        .rows_affected
        > 0)
}

pub async fn finish_archive_generation<M: Mysql>(
    mysql: &M,
    table: &str,
    task_id: i64,
    owner_id: i64,
    generation: &str,
    archive: Option<&str>,
    at: NaiveDateTime,
) -> MysqlResult<bool> {
    // Check the generation in the same indexed write as the descriptor update.
    // An empty source acknowledges the generation without replacing an older backup.
    let sql = format!(
        "UPDATE `{table}` SET json = JSON_REMOVE(
            CASE WHEN ? IS NULL THEN json ELSE JSON_SET(json, '$.status',
                 JSON_SET(COALESCE(JSON_EXTRACT(json, '$.status'), JSON_OBJECT()),
                          '$.archive', CAST(? AS JSON))) END,
            '$.sandboxArchiveGeneration'), updated_at = ?
         WHERE id = ? AND user_id = ? AND is_active IN (1, 2)
           AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.sandboxArchiveGeneration')) = ?
           AND (JSON_EXTRACT(json, '$.status') IS NULL
                OR JSON_TYPE(JSON_EXTRACT(json, '$.status')) = 'OBJECT')"
    );
    Ok(mysql
        .execute(sql, (archive, archive, at, task_id, owner_id, generation))
        .await?
        .rows_affected
        > 0)
}

pub async fn mark_executor_deleted<M: Mysql>(
    mysql: &M,
    table: &str,
    task_id: i64,
    owner_id: i64,
    ids: &[i64],
) -> MysqlResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    use crate::task_store_statements::StatementArg;
    let mut arguments: Vec<StatementArg> = ids.iter().copied().map(StatementArg::Int).collect();
    arguments.extend([StatementArg::Int(task_id), StatementArg::Int(owner_id)]);
    mysql.execute(format!("UPDATE `{table}` SET executor_deleted_at = true WHERE id IN ({placeholders}) AND task_id = ? AND user_id = ?"), arguments).await?;
    Ok(())
}

#[async_trait]
impl<M: Mysql> TaskStoreMaintenance for DefaultTaskStore<M> {
    async fn reserve_sandbox_archive(
        &self,
        task_id: i64,
        owner_id: i64,
        generation: &str,
    ) -> MysqlResult<bool> {
        reserve_archive_generation(
            &self.mysql,
            crate::task_store::TASKS_TABLE,
            task_id,
            owner_id,
            generation,
        )
        .await
    }

    async fn finish_sandbox_archive(
        &self,
        task_id: i64,
        owner_id: i64,
        generation: &str,
        archive: Option<&str>,
        at: NaiveDateTime,
    ) -> MysqlResult<bool> {
        finish_archive_generation(
            &self.mysql,
            crate::task_store::TASKS_TABLE,
            task_id,
            owner_id,
            generation,
            archive,
            at,
        )
        .await
    }

    async fn scan_recent_group_chats(&self, since: NaiveDateTime) -> MysqlResult<Vec<MysqlRow>> {
        scan_group_chats_table(&self.mysql, crate::task_store::TASKS_TABLE, since).await
    }
    async fn scan_maintenance_subtasks(
        &self,
        scan: &MaintenanceScan,
    ) -> MysqlResult<Vec<MysqlRow>> {
        scan_table(&self.mysql, SUBTASKS_TABLE, scan).await
    }

    async fn mark_device_subtask_failed(
        &self,
        _task_id: i64,
        subtask_id: i64,
        owner_id: i64,
        at: NaiveDateTime,
    ) -> MysqlResult<bool> {
        mark_device_failed(&self.mysql, SUBTASKS_TABLE, subtask_id, owner_id, at).await
    }

    async fn save_task_archive(
        &self,
        task_id: i64,
        owner_id: i64,
        archive: &str,
        at: NaiveDateTime,
    ) -> MysqlResult<bool> {
        save_archive(
            &self.mysql,
            crate::task_store::TASKS_TABLE,
            task_id,
            owner_id,
            archive,
            at,
        )
        .await
    }

    async fn update_archive_task_json_on(
        &self,
        sql: &mut dyn RequestSql,
        task_id: i64,
        owner_id: i64,
        json: &str,
        updated_at: &str,
    ) -> MysqlResult<()> {
        self.update_task_json_on(sql, task_id, owner_id, json, updated_at)
            .await?;
        Ok(())
    }

    async fn mark_maintenance_executor_deleted(
        &self,
        task_id: i64,
        owner_id: i64,
        ids: &[i64],
    ) -> MysqlResult<()> {
        mark_executor_deleted(&self.mysql, SUBTASKS_TABLE, task_id, owner_id, ids).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL 8"]
    async fn archive_preserves_concurrent_changes_and_rejects_invalid_status() {
        use brz_mysql::MysqlService;
        use serde_json::{Value, json};
        use wegent_backend_test_support::unique_database_name;

        let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
            .expect("set WEGENT_TEST_MYSQL_ADDRESS to the disposable MySQL fixture")
            .parse()
            .unwrap();
        assert!(address.ip().is_loopback());
        let mysql =
            MysqlService::connect(&format!("mysql://root@{address}/mysql?ssl-mode=disabled"))
                .await
                .unwrap();
        let database = unique_database_name("archive");
        mysql
            .execute(format!("CREATE DATABASE `{database}`"), ())
            .await
            .unwrap();
        let db = MysqlService::connect(&format!(
            "mysql://root@{address}/{database}?ssl-mode=disabled"
        ))
        .await
        .unwrap();
        db.execute("CREATE TABLE tasks (id BIGINT PRIMARY KEY, user_id BIGINT, json JSON, updated_at DATETIME(6), is_active BOOLEAN)", ()).await.unwrap();
        db.execute(
            "INSERT INTO tasks VALUES (7, 9, JSON_OBJECT(), NOW(), TRUE)",
            (),
        )
        .await
        .unwrap();

        let archive = json!({"storageKey": "archive.tar.gz", "sizeBytes": 6816});
        let latest = json!({"spec":{"title":"changed during upload"}, "status":{"status":"CANCELLED","archive":{"old":true}}});
        for (document, valid) in [
            (latest, true),
            (json!({"kind":"Task"}), true),
            (json!({"status":null}), false),
            (json!({"status":"x"}), false),
            (json!({"status":1}), false),
            (json!([]), false),
        ] {
            db.execute(
                "UPDATE tasks SET json = CAST(? AS JSON) WHERE id = 7",
                (document.to_string(),),
            )
            .await
            .unwrap();
            let saved = save_archive(
                &db,
                "tasks",
                7,
                9,
                &archive.to_string(),
                chrono::Utc::now().naive_utc(),
            )
            .await
            .unwrap();
            assert_eq!(saved, valid, "{document}");
            let actual: String = db
                .fetch_one("SELECT CAST(json AS CHAR) FROM tasks WHERE id = 7", ())
                .await
                .unwrap();
            let mut expected = document;
            if valid {
                expected["status"]["archive"] = archive.clone();
            }
            assert_eq!(serde_json::from_str::<Value>(&actual).unwrap(), expected);
        }
        db.execute(
            "UPDATE tasks SET json = JSON_OBJECT(), is_active = 2 WHERE id = 7",
            (),
        )
        .await
        .unwrap();
        let now = chrono::Utc::now().naive_utc();
        assert!(
            reserve_archive_generation(&db, "tasks", 7, 9, "old")
                .await
                .unwrap()
        );
        assert!(
            reserve_archive_generation(&db, "tasks", 7, 9, "new")
                .await
                .unwrap()
        );
        assert!(
            !finish_archive_generation(&db, "tasks", 7, 9, "old", Some("{}"), now)
                .await
                .unwrap()
        );
        assert!(
            finish_archive_generation(&db, "tasks", 7, 9, "new", Some(&archive.to_string()), now)
                .await
                .unwrap()
        );
        assert!(
            reserve_archive_generation(&db, "tasks", 7, 9, "empty")
                .await
                .unwrap()
        );
        assert!(
            !finish_archive_generation(&db, "tasks", 7, 9, "old", Some("{}"), now)
                .await
                .unwrap()
        );
        assert!(
            finish_archive_generation(&db, "tasks", 7, 9, "empty", None, now)
                .await
                .unwrap()
        );
        let actual: String = db
            .fetch_one("SELECT CAST(json AS CHAR) FROM tasks WHERE id = 7", ())
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&actual).unwrap(),
            json!({"status":{"archive":archive}})
        );
        mysql
            .execute(format!("DROP DATABASE `{database}`"), ())
            .await
            .unwrap();
    }

    #[test]
    fn primary_scan_does_not_filter_out_running_or_unassigned_rows_before_cursor_advances() {
        let now = chrono::Utc::now().naive_utc();
        let sql = maintenance_statement(
            "subtasks",
            &MaintenanceScan::CleanupPrimary {
                last_id: 7,
                cutoff: now,
                limit: 2000,
            },
        );
        assert!(sql.contains("id > ? AND created_at <= ? ORDER BY id LIMIT 2000"));
        assert!(!sql.contains("status IN"));
    }

    #[test]
    fn lookback_is_bounded_by_creation_time_and_excludes_deleted_executors() {
        let now = chrono::Utc::now().naive_utc();
        let sql = maintenance_statement(
            "subtasks",
            &MaintenanceScan::CleanupLookback {
                after: now,
                cutoff: now,
                limit: 500,
            },
        );
        assert!(sql.contains("created_at > ? AND created_at <= ?"));
        assert!(sql.contains("executor_deleted_at = false"));
        assert!(!sql.contains("updated_at <="));
    }
}
