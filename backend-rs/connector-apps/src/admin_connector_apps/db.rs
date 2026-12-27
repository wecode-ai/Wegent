// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Administrator catalog with connection counts for the selected apps.

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlRow};

use crate::apps_installed::db::{KIND_COLUMNS, KindRow};

pub(super) struct CatalogRow {
    pub app: KindRow,
    pub connection_count: i64,
}

impl FromMysqlRow for CatalogRow {
    fn from_mysql_row(row: MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            connection_count: row.get_required("connection_count")?,
            app: KindRow::from_mysql_row(row)?,
        })
    }
}

/// Keep the database's slug collation for the join. Group by the application
/// identity so equivalent names do not merge separate catalog entries. Counting
/// only matched grant IDs preserves zero for an app with no active connection.
pub(super) async fn catalog(mysql: &impl Mysql, editable: bool) -> MysqlResult<Vec<CatalogRow>> {
    // The editor already loads managed profiles from their dedicated API.
    // Exclude them before counting grants or transferring tool definitions.
    let filter = if editable {
        "AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.oauthClientEpoch')), '') NOT LIKE BINARY 'piece-v1:%'"
    } else {
        ""
    };
    mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS}, COUNT(c.id) AS connection_count FROM kinds \
                 LEFT JOIN kinds AS c ON c.name = kinds.name \
                 AND c.kind = 'ConnectorConnection' AND c.namespace = 'system' AND c.is_active = 1 \
                 WHERE kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' \
                 AND kinds.user_id = 0 AND kinds.is_active = 1 {filter} \
                 GROUP BY kinds.name, kinds.id ORDER BY kinds.name, kinds.id"
            ),
            (),
        )
        .await
}
