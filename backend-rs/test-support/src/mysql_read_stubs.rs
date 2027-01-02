// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/// Implement only the argument-independent reads of a Mysql or MysqlTransaction
/// double. Keep responses explicit at the call site, including panics on reads
/// that would violate the test's query budget.
#[macro_export]
macro_rules! mysql_read_stubs {
    (shared; $($method:ident => $result:expr,)+) => {
        $( $crate::mysql_read_stubs!(@read [] $method, $result); )+
    };
    (transaction; $($method:ident => $result:expr,)+) => {
        $( $crate::mysql_read_stubs!(@read [mut] $method, $result); )+
    };
    (@read [$($access:ident)?] fetch, $result:expr) => {
        fn fetch<'a, S, A, T>(
            &'a $($access)? self,
            _: S,
            _: A,
        ) -> impl futures_util::Stream<Item = brz_mysql::MysqlResult<T>> + Send + 'a
        where
            S: AsRef<str> + Send + 'a,
            A: brz_mysql::MysqlArgs + Send + 'a,
            T: brz_mysql::FromMysqlRow + Send + 'a,
        {
            $result
        }
    };
    (@read [$($access:ident)?] $method:ident, $result:expr) => {
        async fn $method<S, A, T>(
            &$($access)? self,
            _: S,
            _: A,
        ) -> brz_mysql::MysqlResult<$crate::mysql_read_stubs!(@row $method T)>
        where
            S: AsRef<str> + Send,
            A: brz_mysql::MysqlArgs + Send,
            T: brz_mysql::FromMysqlRow + Send,
        {
            $result
        }
    };
    (@row fetch_one $row:ident) => { $row };
    (@row fetch_optional $row:ident) => { Option<$row> };
    (@row fetch_all $row:ident) => { Vec<$row> };
}
