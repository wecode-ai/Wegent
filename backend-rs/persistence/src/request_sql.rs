// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Caller-owned SQL handle for one request-scoped transaction.
//!
//! The source runs one ASGI request on one SQLAlchemy `Session`, so statements
//! issued by different services during that request share one connection and
//! one transaction. Rust services otherwise take their own pooled handle, so a
//! caller that must preserve the source's transaction hands them this handle
//! instead.
//!
//! A statement may additionally name the task shard it belongs to. The handle
//! resolves that key with the routing policy bound to it, so deployments keep
//! their `{{tasks}}`/`{{subtasks}}` template expansion inside the routing layer
//! and the store never sees a physical table name.
//!
//! The trait is object-safe: the platform keeps `&dyn` service fields, and the
//! concrete [`brz_mysql::MysqlTransactionService`] cannot be named through a
//! generic parameter without leaking `!Send` futures through a trait object.
//!
//! # Same-connection routing invariant
//!
//! Re-keying a statement (`RouteKey::User` before an insert, `RouteKey::Task`
//! once the id exists) must never move the statement off the transaction's
//! physical connection. [`brz_mysql::RoutedMysqlTransaction`] is a borrowed
//! *view*: it carries a routing key for template expansion and executes on the
//! transaction it borrows, which owns exactly one `sqlx` connection. A route
//! cannot open a pool connection or start a second transaction, and the routing
//! policy's output is a SQL replacement (`{{tasks}}` -> `tasks_0509`), not a
//! connection or database selector, so a cross-database crossing is not
//! expressible through this API and needs no runtime rejection.
//!
//! On the create path the owner key and the task key of one request resolve to
//! the same shard by construction: the task id encodes the owner uid
//! (the recorded task `69_956_427_469_753` encodes uid 509, both resolve to
//! shard `0509`), so the pre-insert and post-insert statements stay on the one
//! transaction. The pooled impl is not carrying a Source transaction and may
//! pick a connection per route.

use async_trait::async_trait;
use brz_mysql::{
    FromMysqlRow, Mysql, MysqlExecution, MysqlResult, MysqlRow, MysqlTransaction,
    MysqlTransactionService,
};

use crate::sql_support::StatementArg;
use crate::task_routing::{ByTaskId, ByUserId};

/// One owned statement parameter list shared by both handle kinds.
///
/// `Vec<StatementArg>` is `MysqlArgs`, so the pooled and transactional
/// implementations bind exactly the same values.
pub type StatementArgs = Vec<StatementArg>;

/// The shard key one statement belongs to.
///
/// `User` routes an owner-scoped statement (the placeholder Task insert and the
/// source-group lookup); `Task` routes a statement that already knows its task
/// id (the Task refresh, the subtask reads/writes). `None` runs the statement
/// on the handle's own route, which is what the source's unsharded `kinds` /
/// `projects` reads need.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteKey {
    None,
    User(i64),
    Task(u64),
}

impl RouteKey {
    /// The owner-scoped key, when this statement routes by user.
    pub fn user_key(self) -> Option<ByUserId> {
        match self {
            Self::User(user_id) => Some(ByUserId(user_id.unsigned_abs())),
            Self::None | Self::Task(_) => None,
        }
    }

    /// The task-scoped key, when this statement routes by task.
    pub fn task_key(self) -> Option<ByTaskId> {
        match self {
            Self::Task(task_id) => Some(ByTaskId(task_id)),
            Self::None | Self::User(_) => None,
        }
    }
}

/// A caller-owned SQL handle: the pooled service or an open transaction.
#[async_trait]
pub trait RequestSql: Send {
    /// `Mysql::execute` / `MysqlTransaction::execute` on this handle.
    async fn execute_statement(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<MysqlExecution>;

    /// The first row of `sql`, decoded by the caller.
    async fn fetch_optional_row(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// Every row of `sql`, decoded by the caller.
    async fn fetch_all_rows(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Vec<MysqlRow>>;
}

// An interrupted COM_STMT_PREPARE can leave column definitions for SQLx's
// release ping. Capture identifiers before polling, never at drop time.
struct PendingStatement {
    operation: &'static str,
    context: brz_ctx::Context,
    request_id: Option<std::sync::Arc<str>>,
    pending: bool,
}

impl PendingStatement {
    fn new(operation: &'static str, transaction: Option<&MysqlTransactionService>) -> Self {
        let (context, request_id) = wegent_http_compat::fallback::request_log_context()
            .unwrap_or_else(|| {
                let context = transaction
                    .map(|tx| tx.context().clone())
                    .unwrap_or_else(brz_ctx::Context::current);
                (context, None)
            });
        Self {
            operation,
            context,
            request_id,
            pending: true,
        }
    }

    fn finish<T>(mut self, result: MysqlResult<T>) -> MysqlResult<T> {
        self.pending = false;
        // The SDK drops the inner SQLx future on timeout, but the outer
        // statement completes normally with a typed error.
        if matches!(result, Err(brz_mysql::MysqlError::QueryTimedOut)) {
            self.warn("query_timeout");
        }
        result
    }

    fn warn(&self, reason: &'static str) {
        use std::sync::Mutex;
        use tokio::time::Instant;
        static LAST_WARNING: Mutex<Option<Instant>> = Mutex::new(None);
        let Ok(mut last) = LAST_WARNING.try_lock() else {
            return;
        };
        let now = Instant::now();
        if last.is_some_and(|time| now.duration_since(time).as_secs() < 10) {
            return;
        }
        *last = Some(now);
        drop(last);
        let context = &self.context;
        tracing::warn!(
            operation = self.operation,
            reason,
            request_id = self.request_id.as_deref().or_else(|| context
                .get::<crate::transaction_outcome::ApiRequestId>()
                .map(|id| id.0.as_str())),
            context_request_id = context.request_id().map(tracing::field::display),
            task_id = context.task_id().map(tracing::field::display),
            "MySQL statement interrupted"
        );
    }
}

impl Drop for PendingStatement {
    fn drop(&mut self) {
        if self.pending {
            self.warn("cancelled");
        }
    }
}

#[async_trait]
impl<M: Mysql> RequestSql for &M {
    async fn execute_statement(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<MysqlExecution> {
        let pending = PendingStatement::new("execute_statement", None);
        let result = match route {
            RouteKey::None => Mysql::execute(*self, sql, arguments).await,
            RouteKey::User(user_id) => {
                Mysql::execute(
                    &self.route(ByUserId(user_id.unsigned_abs())),
                    sql,
                    arguments,
                )
                .await
            }
            RouteKey::Task(task_id) => {
                Mysql::execute(&self.route(ByTaskId(task_id)), sql, arguments).await
            }
        };
        pending.finish(result)
    }

    async fn fetch_optional_row(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Option<MysqlRow>> {
        let pending = PendingStatement::new("fetch_optional_row", None);
        let result = match route {
            RouteKey::None => Mysql::fetch_optional(*self, sql, arguments).await,
            RouteKey::User(user_id) => {
                Mysql::fetch_optional(
                    &self.route(ByUserId(user_id.unsigned_abs())),
                    sql,
                    arguments,
                )
                .await
            }
            RouteKey::Task(task_id) => {
                Mysql::fetch_optional(&self.route(ByTaskId(task_id)), sql, arguments).await
            }
        };
        pending.finish(result)
    }

    async fn fetch_all_rows(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Vec<MysqlRow>> {
        let pending = PendingStatement::new("fetch_all_rows", None);
        let result = match route {
            RouteKey::None => Mysql::fetch_all(*self, sql, arguments).await,
            RouteKey::User(user_id) => {
                Mysql::fetch_all(
                    &self.route(ByUserId(user_id.unsigned_abs())),
                    sql,
                    arguments,
                )
                .await
            }
            RouteKey::Task(task_id) => {
                Mysql::fetch_all(&self.route(ByTaskId(task_id)), sql, arguments).await
            }
        };
        pending.finish(result)
    }
}

/// The open transaction handle itself; a `&mut MysqlTransactionService` then
/// coerces to `&mut dyn RequestSql` without an extra reference binding.
#[async_trait]
impl RequestSql for MysqlTransactionService {
    async fn execute_statement(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<MysqlExecution> {
        let pending = PendingStatement::new("execute_statement", Some(self));
        let mut routed = route_transaction(self, route);
        let result = match routed.as_mut() {
            Some(transaction) => MysqlTransaction::execute(transaction, sql, arguments).await,
            None => MysqlTransaction::execute(self, sql, arguments).await,
        };
        pending.finish(result)
    }

    async fn fetch_optional_row(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Option<MysqlRow>> {
        let pending = PendingStatement::new("fetch_optional_row", Some(self));
        let mut routed = route_transaction(self, route);
        let result = match routed.as_mut() {
            Some(transaction) => {
                MysqlTransaction::fetch_optional(transaction, sql, arguments).await
            }
            None => MysqlTransaction::fetch_optional(self, sql, arguments).await,
        };
        pending.finish(result)
    }

    async fn fetch_all_rows(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Vec<MysqlRow>> {
        let pending = PendingStatement::new("fetch_all_rows", Some(self));
        let mut routed = route_transaction(self, route);
        let result = match routed.as_mut() {
            Some(transaction) => MysqlTransaction::fetch_all(transaction, sql, arguments).await,
            None => MysqlTransaction::fetch_all(self, sql, arguments).await,
        };
        pending.finish(result)
    }
}

/// A borrowed transaction handle.
#[async_trait]
impl RequestSql for &mut MysqlTransactionService {
    async fn execute_statement(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<MysqlExecution> {
        RequestSql::execute_statement(*self, route, sql, arguments).await
    }

    async fn fetch_optional_row(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Option<MysqlRow>> {
        RequestSql::fetch_optional_row(*self, route, sql, arguments).await
    }

    async fn fetch_all_rows(
        &mut self,
        route: RouteKey,
        sql: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Vec<MysqlRow>> {
        RequestSql::fetch_all_rows(*self, route, sql, arguments).await
    }
}

/// The routed view of one transaction statement, or `None` when the statement
/// keeps the transaction's own route.
fn route_transaction<'a>(
    transaction: &'a mut MysqlTransactionService,
    route: RouteKey,
) -> Option<brz_mysql::RoutedMysqlTransaction<'a>> {
    match route {
        RouteKey::None => None,
        RouteKey::User(_) => Some(transaction.route(route.user_key()?)),
        RouteKey::Task(_) => Some(transaction.route(route.task_key()?)),
    }
}

/// One typed optional row on a caller-owned handle.
pub async fn fetch_optional_as<T: FromMysqlRow>(
    sql: &mut dyn RequestSql,
    route: RouteKey,
    statement: &str,
    arguments: StatementArgs,
) -> MysqlResult<Option<T>> {
    sql.fetch_optional_row(route, statement, arguments)
        .await?
        .map(T::from_mysql_row)
        .transpose()
}

/// Every typed row of `statement` on a caller-owned handle.
pub async fn fetch_all_as<T: FromMysqlRow>(
    sql: &mut dyn RequestSql,
    route: RouteKey,
    statement: &str,
    arguments: StatementArgs,
) -> MysqlResult<Vec<T>> {
    sql.fetch_all_rows(route, statement, arguments)
        .await?
        .into_iter()
        .map(T::from_mysql_row)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn interruptions_keep_request_ids_outside_scope_and_share_one_warning_budget() {
        use std::sync::{Arc, Mutex};
        use tokio::time::{Duration, advance};
        use wegent_http_compat::fallback::with_request_log_context;

        #[derive(Clone, Default)]
        struct Capture(Arc<Mutex<Vec<u8>>>);

        impl std::io::Write for Capture {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().write(bytes)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let capture = Capture::default();
        let writer = capture.clone();
        let _logs = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .without_time()
                .with_writer(move || writer.clone())
                .finish(),
        );
        let context = brz_ctx::Context::request();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let db = crate::connection::connect(&format!(
            "mysql://test:test@{}/test",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let mut handle = &db;
        let mut pending = handle.fetch_optional_row(RouteKey::None, "SELECT 1", vec![]);
        with_request_log_context(&context, Some(b"api-47"), async {
            assert!(futures_util::poll!(pending.as_mut()).is_pending());
        })
        .await;
        assert!(wegent_http_compat::fallback::request_log_context().is_none());
        drop(pending);
        advance(Duration::from_secs(9)).await;
        drop(PendingStatement::new("suppressed", None));
        advance(Duration::from_secs(1)).await;
        let timeout = PendingStatement::new("execute_statement", None)
            .finish::<()>(Err(brz_mysql::MysqlError::QueryTimedOut));
        assert!(matches!(timeout, Err(brz_mysql::MysqlError::QueryTimedOut)));

        let logs = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
        assert_eq!(logs.matches("MySQL statement interrupted").count(), 2);
        assert!(logs.contains("api-47"));
        assert!(logs.contains(&context.request_id().unwrap().to_string()));
        assert!(logs.contains("cancelled"));
        assert!(!logs.contains("suppressed"));
        assert!(logs.contains("query_timeout"));
    }

    #[test]
    fn user_route_binds_the_owner_key() {
        assert_eq!(RouteKey::User(509).user_key(), Some(ByUserId(509)));
        assert_eq!(RouteKey::User(509).task_key(), None);
    }

    #[test]
    fn task_route_binds_the_task_key() {
        let recorded_task = 69_956_427_469_753_u64;
        assert_eq!(
            RouteKey::Task(recorded_task).task_key(),
            Some(ByTaskId(recorded_task))
        );
        assert_eq!(RouteKey::Task(recorded_task).user_key(), None);
    }

    #[test]
    fn no_route_keeps_the_handle_route() {
        assert_eq!(RouteKey::None.user_key(), None);
        assert_eq!(RouteKey::None.task_key(), None);
    }

    #[test]
    fn negative_owner_ids_route_by_magnitude() {
        assert_eq!(RouteKey::User(-509).user_key(), Some(ByUserId(509)));
    }
}
