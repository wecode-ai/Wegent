// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project deletion shares the task locks, project recheck and soft delete
//! in one transaction. A conflicting task rolls back any tentative detachment.

use super::{
    ProjectsState, active_project_sql, delete_project_error, parse_client_origin,
    parse_include_flag,
};
use crate::flexible_auth::SessionOrApiKeyUser;
use crate::http_compat::FastApiError;
use brz_http_server::{Response, StatusCode};
use brz_mysql::{MysqlRow, MysqlTransaction};
use std::sync::Arc;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_task_store::task_store_project_count::{DetachMode, ProjectDeletionSource};

#[path = "projects_task_deletion.rs"]
pub(super) mod preview;

/// `DELETE /api/projects/{project_id}`: the soft delete. Dual authentication
/// (JWT session or personal API key); both credentials resolve the same owner
/// row, so the deletion's owner scope is unchanged.
#[brz_http_server::delete("/api/projects/:project_id")]
pub(super) async fn delete_project(
    #[inject(state)] state: &Arc<ProjectsState>,
    #[auth] user: SessionOrApiKeyUser,
    project_id: i64,
    client_origin: Option<String>,
    require_empty: Option<String>,
) -> Result<Response, FastApiError> {
    let origin = parse_client_origin(client_origin.as_deref())?;
    let require_empty = parse_include_flag(
        Some(require_empty.as_deref().unwrap_or("false")),
        "require_empty",
    )?;
    let owner = i64::from(user.id);
    let detach = !require_empty && origin != "wework";
    let scope = Deletion {
        project: project_id,
        owner,
        origin,
    };
    let sources = state.task_store.project_deletion_sources(owner);
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            if detach {
                scope.check_project(tx, false).await?;
                for source in &sources {
                    scope.detach(tx, source).await?;
                }
            }
            scope.check_project(tx, true).await?;
            for source in &sources {
                let check = scope.remaining_tasks(source, !require_empty && !detach);
                let row: Option<MysqlRow> = tx
                    .fetch_optional(check, ())
                    .await
                    .map_err(delete_project_error)?;
                if row.is_some() {
                    return Err(FastApiError::detail(
                        StatusCode::CONFLICT,
                        "Project still contains tasks",
                    ));
                }
            }
            let update = format!(
                "UPDATE projects SET is_active=0, updated_at=now() WHERE projects.id = {project_id}"
            );
            tx.execute(update, ()).await.map_err(delete_project_error)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

struct Deletion {
    project: i64,
    owner: i64,
    origin: String,
}

impl Deletion {
    async fn check_project(
        &self,
        tx: &mut impl MysqlTransaction,
        lock: bool,
    ) -> Result<(), FastApiError> {
        let mut sql = active_project_sql(self.project, self.owner, &self.origin);
        if lock {
            sql.push_str(" FOR UPDATE");
        }
        let row: Option<MysqlRow> = tx
            .fetch_optional(sql, ())
            .await
            .map_err(delete_project_error)?;
        row.map(|_| ())
            .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Project not found"))
    }

    async fn detach(
        &self,
        tx: &mut impl MysqlTransaction,
        source: &ProjectDeletionSource,
    ) -> Result<(), FastApiError> {
        let table = &source.table;
        let filter = format!(
            "{table}.project_id = {} AND {table}.user_id = {} AND {table}.is_active != 4 AND {table}.client_origin = {}",
            self.project,
            self.owner,
            quote_sql_literal(&self.origin)
        );
        match source.detach {
            DetachMode::Bulk => {
                let select = format!("SELECT {table}.id \nFROM {table} \nWHERE {filter}");
                let _: Vec<(i64,)> = tx
                    .fetch_all(select, ())
                    .await
                    .map_err(delete_project_error)?;
                detach_matching(tx, table, &filter, Some(self)).await?;
            }
            DetachMode::ById => {
                let select = format!(
                    "SELECT {table}.id AS {table}_id \nFROM {table} \nWHERE {filter} ORDER BY {table}.id"
                );
                let ids: Vec<(i64,)> = tx
                    .fetch_all(select, ())
                    .await
                    .map_err(delete_project_error)?;
                for (id,) in ids {
                    detach_matching(tx, table, &format!("{filter} AND {table}.id = {id}"), None)
                        .await?;
                }
            }
        }
        Ok(())
    }

    fn task_ids(&self, source: &ProjectDeletionSource, alias: &str) -> String {
        let table = &source.table;
        let mut sql = self.scoped_task_ids(source, alias);
        sql.push_str(&format!(
            " AND {table}.is_active IN (1, 3, 4) AND {table}.client_origin = {}",
            quote_sql_literal(&self.origin)
        ));
        sql
    }

    fn scoped_task_ids(&self, source: &ProjectDeletionSource, alias: &str) -> String {
        let table = &source.table;
        let mut sql = format!("SELECT {table}.id AS {alias} \nFROM {table} \nWHERE ");
        if let Some(filter) = &source.filter {
            sql.push_str(filter);
            sql.push_str(" AND ");
        }
        sql.push_str(&format!(
            "{table}.project_id = {} AND {table}.user_id = {} AND {table}.kind = 'Task'",
            self.project, self.owner
        ));
        sql
    }

    fn remaining_tasks(&self, source: &ProjectDeletionSource, pending_only: bool) -> String {
        let table = &source.table;
        let mut sql = self.task_ids(source, &format!("{table}_id"));
        if pending_only {
            sql.push_str(&format!(" AND {table}.is_active = 4"));
        }
        sql.push_str(" \n LIMIT 1");
        sql
    }
}

async fn detach_matching(
    tx: &mut impl MysqlTransaction,
    table: &str,
    filter: &str,
    bulk: Option<&Deletion>,
) -> Result<(), FastApiError> {
    let now = chrono::Local::now().naive_local();
    let sql = format!(
        "UPDATE {table} SET updated_at='{}', project_id=0 WHERE {filter}",
        now.format("%Y-%m-%d %H:%M:%S%.6f")
    );
    tx.execute(sql, ()).await.map_err(|error| {
        if let (
            Some(scope),
            brz_mysql::MysqlError::Database {
                code: Some(code @ (1205 | 1213)),
                message,
                ..
            },
        ) = (bulk, &error)
        {
            return FastApiError::detail(
                StatusCode::INTERNAL_SERVER_ERROR,
                scope.lock_error(table, now, i64::from(*code), message),
            );
        }
        delete_project_error(error)
    })?;
    Ok(())
}

impl Deletion {
    // The Python endpoint exposes str(SQLAlchemy OperationalError) on a bulk
    // detach failure. Use the same bound values and clock as the UPDATE.
    fn lock_error(
        &self,
        table: &str,
        now: chrono::NaiveDateTime,
        code: i64,
        message: &str,
    ) -> String {
        use chrono::{Datelike, Timelike};
        let mut parts = vec![
            now.year(),
            now.month() as i32,
            now.day() as i32,
            now.hour() as i32,
            now.minute() as i32,
        ];
        let micros = now.nanosecond() / 1000;
        if now.second() != 0 || micros != 0 {
            parts.push(now.second() as i32);
        }
        if micros != 0 {
            parts.push(micros as i32);
        }
        let date = parts
            .iter()
            .map(i32::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let reason =
            wegent_python_compat::json_compat::python_repr(&serde_json::Value::from(message));
        format!(
            "Failed to delete project: (pymysql.err.OperationalError) ({code}, {reason})\n\
            [SQL: UPDATE {table} SET updated_at=%(updated_at)s, project_id=%(project_id)s WHERE {table}.project_id = %(project_id_1)s AND {table}.user_id = %(user_id_1)s AND {table}.is_active != %(is_active_1)s AND {table}.client_origin = %(client_origin_1)s]\n\
            [parameters: {{'updated_at': datetime.datetime({date}), 'project_id': 0, 'project_id_1': {}, 'user_id_1': {}, 'is_active_1': 4, 'client_origin_1': '{}'}}]\n\
            (Background on this error at: https://sqlalche.me/e/20/e3q8)",
            self.project, self.owner, self.origin
        )
    }
}

#[test]
fn bulk_lock_error_uses_the_actual_shard_and_update_time() {
    let scope = Deletion {
        project: 42,
        owner: 7,
        origin: "frontend".into(),
    };
    for table in ["tasks", "tasks_0099"] {
        let t = chrono::NaiveDate::from_ymd_opt(2025, 1, 2)
            .unwrap()
            .and_hms_micro_opt(3, 4, 0, 12)
            .unwrap();
        let detail = scope.lock_error(table, t, 1205, "busy");
        assert!(detail.contains(&format!("[SQL: UPDATE {table} SET")));
        assert!(detail.contains("datetime.datetime(2025, 1, 2, 3, 4, 0, 12)"));
        assert!(detail.contains("'project_id_1': 42, 'user_id_1': 7"));
        assert!(
            scope
                .lock_error(table, t.date().and_hms_opt(3, 4, 0).unwrap(), 1213, "busy")
                .contains("datetime.datetime(2025, 1, 2, 3, 4)")
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

    #[tokio::test]
    async fn bulk_detach_reuses_the_key_scan_filter_and_excludes_pending_deletions() {
        let db = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("UPDATE ") {
                return (vec![], vec![]);
            }
            let row = vec![("id", Cell::I64(8))];
            (row.clone(), vec![row])
        })
        .await;
        let scope = Deletion {
            project: 19,
            owner: 7,
            origin: "frontend".into(),
        };
        let source = ProjectDeletionSource {
            table: "tasks".into(),
            filter: Some("tasks.user_id IN (7)".into()),
            detach: DetachMode::Bulk,
        };
        transaction_outcome::run(
            &db.mysql,
            async |tx| {
                scope.detach(tx, &source).await?;
                Ok(Completion::Commit(()))
            },
            FastApiError::internal,
        )
        .await
        .unwrap();
        let sql = db.queries();
        let filter = "tasks.project_id = 19 AND tasks.user_id = 7 AND tasks.is_active != 4 AND tasks.client_origin = 'frontend'";
        assert_eq!(sql.len(), 2);
        assert_eq!(
            sql[0],
            format!("SELECT tasks.id \nFROM tasks \nWHERE {filter}")
        );
        assert!(sql[1].starts_with("UPDATE tasks SET updated_at='"));
        assert!(sql[1].ends_with(&format!("', project_id=0 WHERE {filter}")));
        assert!(
            scope
                .remaining_tasks(&source, false)
                .contains("WHERE tasks.user_id IN (7) AND tasks.project_id = 19")
        );
    }
}
