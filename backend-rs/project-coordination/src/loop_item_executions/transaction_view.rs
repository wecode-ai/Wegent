// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Read through existing Mysql repositories without leaving the writer's transaction.
use std::sync::Arc;

use brz_mysql::{
    FromMysqlRow, Mysql, MysqlArgs, MysqlExecution, MysqlResult, MysqlRouteKey, MysqlRouting,
    MysqlService, MysqlTransaction, MysqlTransactionService,
};
use futures_util::{Stream, TryStreamExt, stream};
use tokio::sync::Mutex;

/// The unsharded project store uses shared-reference query helpers. Serialize
/// their reads on the borrowed transaction so they see just-flushed mutations.
/// The caller retains sole responsibility for the outer commit or rollback.
pub struct TransactionView<'a> {
    tx: Arc<Mutex<&'a mut MysqlTransactionService>>,
    pool: &'a MysqlService,
}

impl<'a> TransactionView<'a> {
    pub fn new(tx: &'a mut MysqlTransactionService, pool: &'a MysqlService) -> Self {
        Self {
            tx: Arc::new(Mutex::new(tx)),
            pool,
        }
    }
}

impl Mysql for TransactionView<'_> {
    type Transaction = MysqlTransactionService;

    fn with_route<R: MysqlRouting + 'static>(&self, routing: R) -> MysqlService {
        self.pool.with_route(routing)
    }

    fn route<K: MysqlRouteKey>(&self, _key: K) -> Self {
        // Project handles have no sharding policy. Preserve the pinned connection.
        Self {
            tx: Arc::clone(&self.tx),
            pool: self.pool,
        }
    }

    async fn execute<S: AsRef<str> + Send, A: MysqlArgs + Send>(
        &self,
        sql: S,
        args: A,
    ) -> MysqlResult<MysqlExecution> {
        let sql = sql.as_ref();
        self.tx.lock().await.execute(sql, args).await
    }

    async fn fetch_optional<S, A, T>(&self, sql: S, args: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        let sql = sql.as_ref();
        self.tx.lock().await.fetch_optional(sql, args).await
    }

    async fn fetch_one<S, A, T>(&self, sql: S, args: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        let sql = sql.as_ref();
        self.tx.lock().await.fetch_one(sql, args).await
    }

    async fn fetch_all<S, A, T>(&self, sql: S, args: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.tx.lock().await.fetch_all(sql, args).await
    }

    fn fetch<'s, S, A, T>(
        &'s self,
        sql: S,
        args: A,
    ) -> impl Stream<Item = MysqlResult<T>> + Send + 's
    where
        S: AsRef<str> + Send + 's,
        A: MysqlArgs + Send + 's,
        T: FromMysqlRow + Send + 's,
    {
        stream::once(async move {
            self.fetch_all(sql, args)
                .await
                .map(|rows| stream::iter(rows.into_iter().map(Ok)))
        })
        .try_flatten()
    }

    async fn with_transaction<T, F>(&self, operation: F) -> MysqlResult<T>
    where
        T: Send,
        F: for<'tx> AsyncFnOnce(&'tx mut Self::Transaction) -> MysqlResult<T> + Send,
    {
        self.tx.lock().await.with_transaction(operation).await
    }
}
