// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Read-only execution admission for personally installable marketplace agents.

use brz_mysql::{Mysql, MysqlResult};
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

const PUBLICATION: &str = "STRAIGHT_JOIN marketplace_resources
    ON marketplace_resources.kind_id = kinds.id
    AND marketplace_resources.resource_type = 'agent'
    AND marketplace_resources.owner_user_id = kinds.user_id";

// Keep the marketplace's compatibility for legacy scalar settings. A missing
// setting allows personal installation; an explicit JSON null does not.
const ELIGIBLE: &str = "kinds.kind = 'Team' AND kinds.is_active = true AND kinds.user_id <> 0
    AND CAST(kinds.json->>'$.spec.capability.visibility' AS BINARY) = 'public'
    AND CAST(kinds.json->>'$.spec.capability.publishStatus' AS BINARY) = 'published'
    AND CASE JSON_TYPE(kinds.json->'$.spec.capability.allowPersonalInstall')
        WHEN 'BOOLEAN' THEN kinds.json->>'$.spec.capability.allowPersonalInstall' = 'true'
        WHEN 'STRING' THEN LENGTH(kinds.json->>'$.spec.capability.allowPersonalInstall') <> 0
        WHEN 'INTEGER' THEN (kinds.json->>'$.spec.capability.allowPersonalInstall' + 0) <> 0
        WHEN 'DOUBLE' THEN (kinds.json->>'$.spec.capability.allowPersonalInstall' + 0) <> 0
        ELSE kinds.json->'$.spec.capability.allowPersonalInstall' IS NULL
    END";

/// At most two eligible agents are needed to distinguish a match from ambiguity.
pub async fn by_name<M: Mysql>(
    mysql: &M,
    namespace: &str,
    name: &str,
    owner: Option<i64>,
) -> MysqlResult<Vec<KindRow>> {
    // Use the column collations for the index lookup and preserve exact
    // namespace and name matching when filtering the candidates.
    let lookup = format!(
        "SELECT {KIND_COLUMNS} FROM kinds FORCE INDEX (idx_kinds_name_kind_ns_active)
         {PUBLICATION} WHERE kinds.name = ? AND kinds.namespace = ?
         AND CAST(kinds.name AS BINARY) = CAST(? AS BINARY)
         AND CAST(kinds.namespace AS BINARY) = CAST(? AS BINARY)
         AND {ELIGIBLE}"
    );
    if let Some(owner) = owner {
        return mysql
            .fetch_all(
                format!("{lookup} AND kinds.user_id = ? LIMIT 2"),
                (name, namespace, name, namespace, owner),
            )
            .await;
    }
    mysql
        .fetch_all(
            format!("{lookup} LIMIT 2"),
            (name, namespace, name, namespace),
        )
        .await
}

/// Revalidate a specific publication, including after session commit.
pub async fn by_id<M: Mysql>(mysql: &M, id: i64) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds {PUBLICATION}
            WHERE kinds.id = ? AND {ELIGIBLE}"
            ),
            (id,),
        )
        .await
}
