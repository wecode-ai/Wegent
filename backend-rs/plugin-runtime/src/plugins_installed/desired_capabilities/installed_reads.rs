// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{InstalledKindRow, KIND_COLUMNS, MysqlExecutor, MysqlResult};

/// One `db.query(Kind).filter(user_id, kind, namespace='default')` read.
pub(super) async fn installed_kind_rows<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    kind: &'static str,
) -> MysqlResult<Vec<InstalledKindRow>> {
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {user_id} AND kinds.kind = '{kind}' \
         AND kinds.namespace = 'default'"
    );
    query.fetch_all(&sql, ()).await
}

/// Only active installs need device release overrides. The tombstone pass
/// reads owned inactive installs separately with installed_kind_rows_for_ids.
pub(super) async fn dispatched_kind_rows<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    kind: &'static str,
    only_ids: &[i64],
) -> MysqlResult<Vec<InstalledKindRow>> {
    let list = only_ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let filter = if only_ids.is_empty() {
        "kinds.id IN (NULL) AND (1 != 1)".to_owned()
    } else {
        format!("kinds.id IN ({list})")
    };
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {user_id} AND kinds.kind = '{kind}' AND kinds.namespace = 'default' AND kinds.is_active=true AND {filter}"
    );
    query.fetch_all(sql, ()).await
}

/// One `db.query(Kind).filter(user_id, kind, namespace='default', id IN ids)`
/// read, with SQLAlchemy's empty-list guard.
pub(super) async fn installed_kind_rows_for_ids<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    kind: &'static str,
    only_ids: &[i64],
) -> MysqlResult<Vec<InstalledKindRow>> {
    let (filter, id_arguments) = crate::sql_support::id_in_clause("kinds.id", only_ids);
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = '{kind}' \
         AND kinds.namespace = 'default' AND {filter}"
    );
    let mut arguments = vec![crate::sql_support::StatementArg::Int(user_id)];
    arguments.extend(id_arguments);
    query.fetch_all(&sql, arguments).await
}
