// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Read-only execution admission for personally installable marketplace agents.

use brz_mysql::{Mysql, MysqlResult};
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

// The virtual kinds key uses the same public and personal-install settings as
// the market. The publication row is also required for execution.
const PUBLICATION: &str = "JOIN marketplace_resources
    ON marketplace_resources.kind_id = kinds.id
    AND marketplace_resources.resource_type = 'agent'
    AND marketplace_resources.owner_user_id = kinds.user_id";

/// At most two eligible agents are needed to distinguish a match from ambiguity.
pub async fn by_name<M: Mysql>(
    mysql: &M,
    namespace: &str,
    name: &str,
    owner: Option<i64>,
) -> MysqlResult<Vec<KindRow>> {
    let key = format!("{}:{namespace}{name}", namespace.len());
    let lookup = format!(
        "SELECT {KIND_COLUMNS} FROM kinds FORCE INDEX (idx_kinds_marketplace_execution)
         {PUBLICATION} WHERE kinds.marketplace_execution_name = ?"
    );
    if let Some(owner) = owner {
        return mysql
            .fetch_all(
                format!("{lookup} AND kinds.user_id = ? LIMIT 2"),
                (key, owner),
            )
            .await;
    }
    mysql.fetch_all(format!("{lookup} LIMIT 2"), (key,)).await
}

/// Revalidate a specific publication, including after session commit.
pub async fn by_id<M: Mysql>(mysql: &M, id: i64) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds {PUBLICATION}
            WHERE kinds.id = ? AND kinds.marketplace_execution_name IS NOT NULL"
            ),
            (id,),
        )
        .await
}
