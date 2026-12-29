// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Carry a business outcome out of `Mysql::with_transaction`.
//!
//! `Mysql::with_transaction` commits on `Ok` and rolls back on `Err`, so an
//! operation that ends in a non-database rejection must choose that end
//! explicitly. [`Completion`] names the choice and [`run`] performs it: a
//! [`Completion::Rollback`] outcome is still returned to the caller as its
//! value, but the transaction is rolled back first.
//!
//! Source SQLAlchemy sessions behave the same way: `db.commit()` keeps the
//! flushed writes, while an exception leaves the session to `db.rollback()`.
//! A rejection is not a database failure, so [`run`] carries it out of the
//! closure through a sentinel error that is recognised here and never reaches
//! the response.

use std::{any::type_name, pin::Pin, time::Instant};

use brz_mysql::{
    Mysql, MysqlError, MysqlResult, MysqlService, MysqlTransactionOptions, MysqlTransactionService,
    RequestMysql,
};
use bytes::Bytes;
use tokio::sync::oneshot;

/// The sanitized API log header, distinct from the internal request UUID.
pub struct ApiRequestId(pub String);

/// What a transaction decided once its writes are done.
pub enum Completion<T> {
    /// `db.commit()`: keep the flushed writes and return `T`.
    Commit(T),
    /// `db.rollback()`: discard the writes and keep `T` as the outcome.
    Rollback(T),
}

/// Sentinel reason that ends a transaction with a rollback. [`run`] replaces it
/// with the stored outcome, so it is never rendered.
const ROLLBACK_REASON: &str = "transaction outcome rolled back";

/// Runs `operation` in one writer transaction.
///
/// [`Completion::Commit`] commits and returns its value;
/// [`Completion::Rollback`] rolls back and still returns its value; a
/// business error from the operation rolls back and is returned unchanged; a
/// real database failure rolls back and is rendered by `database_error`.
// Forward the operation directly: a transaction callback may itself contain
// a large state machine, and these adapters have no work to do after it.
pub fn run<M, T, E, F>(
    mysql: &M,
    operation: F,
    database_error: fn() -> E,
) -> impl Future<Output = Result<T, E>>
where
    M: Mysql,
    T: Send,
    E: Send,
    F: for<'a> AsyncFnOnce(&'a mut M::Transaction) -> Result<Completion<T>, E> + Send,
{
    run_with_options(
        mysql,
        MysqlTransactionOptions::default(),
        operation,
        database_error,
    )
}

/// Apply options to this transaction only, preserving [`run`]'s rollback contract.
pub fn run_with_options<M, T, E, F>(
    mysql: &M,
    options: MysqlTransactionOptions,
    operation: F,
    database_error: fn() -> E,
) -> impl Future<Output = Result<T, E>>
where
    M: Mysql,
    T: Send,
    E: Send,
    F: for<'a> AsyncFnOnce(&'a mut M::Transaction) -> Result<Completion<T>, E> + Send,
{
    run_named(mysql, options, operation, database_error, type_name::<F>())
}

// The driver deadline covers the entire transaction, so cancellation can
// bypass the statement error logger, including while waiting for a response.
async fn run_named<M, T, E, F>(
    mysql: &M,
    options: MysqlTransactionOptions,
    operation: F,
    database_error: fn() -> E,
    name: &'static str,
) -> Result<T, E>
where
    M: Mysql,
    T: Send,
    E: Send,
    F: for<'a> AsyncFnOnce(&'a mut M::Transaction) -> Result<Completion<T>, E> + Send,
{
    let started = Instant::now();
    let mut phase = "begin";
    let mut outcome: Option<Result<T, E>> = None;
    let result = mysql
        .with_transaction_options(options, async |transaction| {
            phase = "operation";
            // Keep the operation state out of the driver deadline and transaction futures.
            let result = Box::pin(operation(transaction)).await;
            phase = if matches!(result, Ok(Completion::Commit(_))) {
                "commit"
            } else {
                "rollback"
            };
            match result {
                Ok(Completion::Commit(value)) => Ok(value),
                Ok(Completion::Rollback(value)) => {
                    outcome = Some(Ok(value));
                    Err(rollback())
                }
                Err(error) => {
                    outcome = Some(Err(error));
                    Err(rollback())
                }
            }
        })
        .await;
    match result {
        Ok(value) => Ok(value),
        // A failed rollback surfaces as `MysqlError::TransactionRollback`,
        // which is a real database failure and takes the branch below.
        Err(error) if is_rollback(&error) => outcome.unwrap_or_else(|| {
            tracing::error!(%error, "transaction rollback outcome was lost");
            Err(database_error())
        }),
        Err(error) => {
            log_failure(name, started, phase, &error, 1);
            Err(database_error())
        }
    }
}

/// Keeps a read-only request transaction open until the HTTP body is released.
pub struct ResponseBodyLease {
    _released: oneshot::Sender<()>,
}

impl ResponseBodyLease {
    /// Preserve the payload and its known length until the transport releases it.
    pub fn hold(self, bytes: impl Into<Bytes>) -> Bytes {
        struct Body {
            bytes: Bytes,
            _lease: ResponseBodyLease,
        }

        impl AsRef<[u8]> for Body {
            fn as_ref(&self) -> &[u8] {
                &self.bytes
            }
        }

        Bytes::from_owner(Body {
            bytes: bytes.into(),
            _lease: self,
        })
    }
}

/// Run a request's database work. Writes commit before returning their result.
/// Read-only outcomes, including validation failures, roll back after the
/// response body is sent or dropped, just like the request-scoped source session.
pub async fn run_until_response<T, E, F>(
    mysql: &MysqlService,
    operation: F,
    database_error: fn() -> E,
) -> (Result<T, E>, ResponseBodyLease)
where
    T: Send + 'static,
    E: Send + 'static,
    F: for<'a> FnOnce(
            &'a mut MysqlTransactionService,
        )
            -> Pin<Box<dyn Future<Output = Result<Completion<T>, E>> + Send + 'a>>
        + Send
        + 'static,
{
    run_until_response_in(mysql, None, operation, database_error).await
}

/// Preserve the injected request identity across the response lease. The
/// borrowed request handle cannot outlive the handler, so bind its context
/// to the same shared pool before opening the transaction.
pub async fn run_until_response_in<T, E, F>(
    mysql: &MysqlService,
    request: Option<&RequestMysql<'_>>,
    operation: F,
    database_error: fn() -> E,
) -> (Result<T, E>, ResponseBodyLease)
where
    T: Send + 'static,
    E: Send + 'static,
    F: for<'a> FnOnce(
            &'a mut MysqlTransactionService,
        )
            -> Pin<Box<dyn Future<Output = Result<Completion<T>, E>> + Send + 'a>>
        + Send
        + 'static,
{
    // The response lease outlives the route future. Capture the context before
    // spawning so nested dependencies also see the request that opened it.
    let context = request
        .map(|request| request.context().clone())
        .unwrap_or_else(brz_ctx::Context::current);
    let mysql = mysql.clone();
    let (lease, released) = oneshot::channel();
    let (ready, result) = oneshot::channel();
    tokio::spawn(async move {
        let mut ready = Some(ready);
        let execute = async |transaction: &mut MysqlTransactionService| {
            let outcome = match operation(transaction).await {
                Ok(Completion::Commit(value)) => return Ok(Completion::Commit(Some(value))),
                Ok(Completion::Rollback(value)) => Ok(value),
                Err(error) => Err(error),
            };
            if ready
                .take()
                .expect("request transaction runs once")
                .send(outcome)
                .is_ok()
            {
                let _ = released.await;
            }
            Ok(Completion::Rollback(None))
        };
        let result = context
            .scope(run_named(
                &mysql.with_ctx(&context),
                MysqlTransactionOptions::default(),
                execute,
                database_error,
                type_name::<F>(),
            ))
            .await;
        if let Some(ready) = ready {
            let outcome = result.and_then(|value| value.ok_or_else(database_error));
            let _ = ready.send(outcome);
        }
    });
    (
        result.await.unwrap_or_else(|_| Err(database_error())),
        ResponseBodyLease { _released: lease },
    )
}

pub async fn run_mysql_with_deadlock_retry<M, T, F>(mysql: &M, operation: F) -> MysqlResult<T>
where
    M: Mysql,
    T: Send,
    F: for<'a> AsyncFnOnce(&'a mut M::Transaction) -> MysqlResult<T> + Send + Copy,
{
    run_mysql_with_deadlock_retry_options(mysql, MysqlTransactionOptions::default(), operation)
        .await
}

pub async fn run_mysql_with_deadlock_retry_options<M, T, F>(
    mysql: &M,
    options: MysqlTransactionOptions,
    operation: F,
) -> MysqlResult<T>
where
    M: Mysql,
    T: Send,
    F: for<'a> AsyncFnOnce(&'a mut M::Transaction) -> MysqlResult<T> + Send + Copy,
{
    const MAX_ATTEMPTS: usize = 3;
    let name = type_name::<F>();
    for attempt in 1..=MAX_ATTEMPTS {
        let started = Instant::now();
        match mysql.with_transaction_options(options, operation).await {
            Ok(value) => return Ok(value),
            Err(error) if error.database_code() == Some(1213) && attempt < MAX_ATTEMPTS => {
                tracing::warn!(
                    database_code = error.database_code(),
                    operation = name,
                    attempt,
                    "restarting transaction after MySQL deadlock"
                );
            }
            Err(error) => {
                log_failure(name, started, "transaction", &error, attempt);
                return Err(error);
            }
        }
    }
    unreachable!("deadlock retry loop always returns")
}

/// Driver messages can contain bound values (e.g. duplicate key errors).
pub fn failure_reason(error: &MysqlError) -> &'static str {
    match error {
        MysqlError::QueryTimedOut => "MySQL query timed out",
        MysqlError::PoolTimedOut => "MySQL connection acquisition timed out",
        MysqlError::Database { .. } => "MySQL request failed",
        MysqlError::TransactionRollback { .. } => "MySQL rollback failed",
        MysqlError::RowNotFound => "MySQL row was not found",
        _ => "MySQL client error",
    }
}

fn log_failure(
    operation: &'static str,
    started: Instant,
    phase: &str,
    error: &MysqlError,
    attempt: usize,
) {
    let context = brz_ctx::Context::current();
    tracing::error!(
        error = failure_reason(error),
        operation,
        phase,
        attempt,
        elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
        query_timeout_ms = crate::connection::QUERY_TIMEOUT.as_millis() as u64,
        request_id = context.get::<ApiRequestId>().map(|id| id.0.as_str()),
        context_request_id = context.request_id().map(tracing::field::display),
        database_code = error.database_code(),
        sql_state = error.database_sql_state(),
        "transaction failed"
    );
}

/// The error that ends the transaction without a commit. A failed rollback is
/// reported as `MysqlError::TransactionRollback`, which is a real database
/// failure and is mapped by the caller instead.
fn rollback() -> MysqlError {
    MysqlError::InvalidQuery {
        reason: ROLLBACK_REASON.to_owned(),
    }
}

/// Whether `error` is [`run`]'s own rollback sentinel.
fn is_rollback(error: &MysqlError) -> bool {
    matches!(error, MysqlError::InvalidQuery { reason } if reason == ROLLBACK_REASON)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use wegent_http_compat::FastApiError;

    use brz_mysql::{
        FromMysqlRow, Mysql, MysqlArgs, MysqlExecution, MysqlResult, MysqlRouteKey, MysqlRouting,
        MysqlService, MysqlTransaction,
    };

    #[test]
    fn the_rollback_sentinel_is_recognised_and_nothing_else_is() {
        assert!(is_rollback(&rollback()));
        assert!(!is_rollback(&MysqlError::InvalidQuery {
            reason: "FOR UPDATE is not allowed in fetch queries".to_owned(),
        }));
        assert!(!is_rollback(&MysqlError::RowNotFound));
        assert!(!is_rollback(&MysqlError::TransactionRollback {
            operation: Box::new(rollback()),
            rollback: Box::new(MysqlError::RowNotFound),
        }));
    }

    /// Records whether the transaction ended with a commit or a rollback, which
    /// is what `brz-mysql` decides from the closure's `Ok`/`Err`.
    #[derive(Clone, Default)]
    struct RecordingMysql {
        endings: Arc<Mutex<Vec<&'static str>>>,
        failures: Arc<Mutex<Vec<MysqlError>>>,
    }

    impl RecordingMysql {
        fn endings(&self) -> Vec<&'static str> {
            self.endings.lock().unwrap().clone()
        }
    }

    struct RecordingTransaction;

    impl Mysql for RecordingMysql {
        type Transaction = RecordingTransaction;

        fn with_route<R: MysqlRouting + 'static>(&self, _: R) -> MysqlService {
            panic!("the unit test has no pool")
        }

        fn route<K: MysqlRouteKey>(&self, _: K) -> Self {
            self.clone()
        }

        async fn fetch_optional<S, A, T>(&self, _: S, _: A) -> MysqlResult<Option<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(None)
        }

        async fn fetch_all<S, A, T>(&self, _: S, _: A) -> MysqlResult<Vec<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(Vec::new())
        }

        async fn execute<S, A>(&self, _: S, _: A) -> MysqlResult<MysqlExecution>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
        {
            Ok(MysqlExecution {
                rows_affected: 0,
                last_insert_id: 0,
            })
        }

        async fn fetch_one<S, A, T>(&self, _: S, _: A) -> MysqlResult<T>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Err(MysqlError::RowNotFound)
        }

        fn fetch<'a, S, A, T>(
            &'a self,
            _: S,
            _: A,
        ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a
        where
            S: AsRef<str> + Send + 'a,
            A: MysqlArgs + Send + 'a,
            T: FromMysqlRow + Send + 'a,
        {
            futures_util::stream::empty()
        }

        async fn with_transaction<T, F>(&self, operation: F) -> MysqlResult<T>
        where
            T: Send,
            F: for<'a> AsyncFnOnce(&'a mut Self::Transaction) -> MysqlResult<T> + Send,
        {
            if let Some(error) = self.failures.lock().unwrap().pop() {
                self.endings.lock().unwrap().push("rollback");
                return Err(error);
            }
            let result = operation(&mut RecordingTransaction).await;
            self.endings
                .lock()
                .unwrap()
                .push(if result.is_ok() { "commit" } else { "rollback" });
            result
        }
    }

    impl MysqlTransaction for RecordingTransaction {
        async fn execute<S, A>(&mut self, _: S, _: A) -> MysqlResult<MysqlExecution>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
        {
            Ok(MysqlExecution {
                rows_affected: 0,
                last_insert_id: 0,
            })
        }

        async fn fetch_optional<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Option<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(None)
        }

        async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<T>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Err(MysqlError::RowNotFound)
        }

        fn fetch<'a, S, A, T>(
            &'a mut self,
            _: S,
            _: A,
        ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a
        where
            S: AsRef<str> + Send + 'a,
            A: MysqlArgs + Send + 'a,
            T: FromMysqlRow + Send + 'a,
        {
            futures_util::stream::empty()
        }

        async fn fetch_all<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Vec<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(Vec::new())
        }
    }

    #[tokio::test]
    async fn a_business_rejection_rolls_the_transaction_back() {
        // The create flow's scope resolution ends with `return Err(..)`; if it
        // were wrapped as `Ok(Err(..))`, `with_transaction` would commit the
        // partial transaction instead (the recorded `observed_end: commit`).
        let mysql = RecordingMysql::default();
        let result: Result<(), FastApiError> = run(
            &mysql,
            async |_transaction| Err(FastApiError::internal()),
            FastApiError::internal,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(mysql.endings(), ["rollback"]);
    }

    #[tokio::test]
    async fn a_completed_operation_commits() {
        let mysql = RecordingMysql::default();
        let value = run(
            &mysql,
            async |_transaction| Ok(Completion::Commit(7_u8)),
            FastApiError::internal,
        )
        .await
        .expect("commit");
        assert_eq!(value, 7);
        assert_eq!(mysql.endings(), ["commit"]);
    }

    #[tokio::test]
    async fn a_rollback_completion_still_returns_its_value() {
        let mysql = RecordingMysql::default();
        let value = run(
            &mysql,
            async |_transaction| Ok(Completion::Rollback(9_u8)),
            FastApiError::internal,
        )
        .await
        .expect("rollback outcome");
        assert_eq!(value, 9);
        assert_eq!(mysql.endings(), ["rollback"]);
    }

    #[tokio::test]
    async fn a_deadlock_restarts_the_whole_transaction() {
        let mysql = RecordingMysql::default();
        mysql.failures.lock().unwrap().push(MysqlError::Database {
            code: Some(1213),
            sql_state: Some("40001".to_owned()),
            message: "Deadlock found".to_owned(),
        });
        let value = run_mysql_with_deadlock_retry(&mysql, async |_transaction| Ok(7_u8))
            .await
            .expect("retry succeeds");
        assert_eq!(value, 7);
        assert_eq!(mysql.endings(), ["rollback", "commit"]);
    }

    #[tokio::test]
    async fn deadlock_retries_are_bounded() {
        let mysql = RecordingMysql::default();
        for _ in 0..3 {
            mysql.failures.lock().unwrap().push(MysqlError::Database {
                code: Some(1213),
                sql_state: Some("40001".to_owned()),
                message: "Deadlock found".to_owned(),
            });
        }
        let result = run_mysql_with_deadlock_retry(&mysql, async |_transaction| Ok(7_u8)).await;
        assert!(result.is_err());
        assert_eq!(mysql.endings(), ["rollback", "rollback", "rollback"]);
    }

    #[tokio::test]
    async fn other_database_failures_do_not_retry() {
        let mysql = RecordingMysql::default();
        mysql.failures.lock().unwrap().push(MysqlError::Database {
            code: Some(1146),
            sql_state: Some("42S02".to_owned()),
            message: "Table missing".to_owned(),
        });
        let result = run_mysql_with_deadlock_retry(&mysql, async |_transaction| Ok(7_u8)).await;
        assert!(result.is_err());
        assert_eq!(mysql.endings(), ["rollback"]);
    }
}
