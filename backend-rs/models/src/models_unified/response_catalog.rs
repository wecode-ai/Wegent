// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeSet, HashSet};

use brz_mysql::{FromMysqlRow, Mysql};
use brz_redis::Redis;

#[derive(FromMysqlRow)]
struct ModelCandidate {
    name: String,
}

/// Names in the scopes used to resolve an explicit Responses override.
pub async fn list_models<M: Mysql + Sync, R: Redis>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user: (i32, &str),
    namespace: &str,
    allowed: Option<&HashSet<String>>,
) -> anyhow::Result<Vec<String>> {
    let (user_id, user_name) = user;
    let mut group = None;
    if namespace != "default" {
        let roles = crate::permissions::effective_roles_for_names(
            mysql,
            resolvers,
            redis,
            i64::from(user_id),
            &[namespace.to_owned()],
            true,
        )
        .await?;
        if !roles.is_empty() {
            group = Some(namespace);
        }
    }
    let (sql, args) = catalog_query(user_id, user_name, group, allowed)?;
    let rows: Vec<ModelCandidate> = mysql.fetch_all(sql, args).await?;
    Ok(rows
        .into_iter()
        .map(|row| row.name)
        .filter(|name| {
            !name.is_empty()
                && !name.contains('#')
                && allowed.is_none_or(|names| names.contains(name))
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect())
}

fn catalog_query(
    user_id: i32,
    user_name: &str,
    group: Option<&str>,
    allowed: Option<&HashSet<String>>,
) -> serde_json::Result<(String, Vec<String>)> {
    let mut sql = String::new();
    let mut args = Vec::new();
    let (name, requested) = if let Some(allowed) = allowed {
        sql.push_str(
            "WITH requested AS (SELECT candidate.name FROM JSON_TABLE(?, '$[*]' COLUMNS( \
         name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci PATH '$' \
             )) AS candidate) ",
        );
        args.push(serde_json::to_string(allowed)?);
        (
            "requested.name",
            "INNER JOIN requested ON requested.name = kinds.name",
        )
    } else {
        ("kinds.name", "")
    };
    let active = "kinds.kind = 'Model' AND kinds.is_active = 1";
    let same_public_name = if allowed.is_some() {
        "earlier.name = kinds.name"
    } else {
        "earlier.name = kinds.name AND CAST(earlier.name AS BINARY) = CAST(kinds.name AS BINARY)"
    };
    sql.push_str(&format!(
        "SELECT {name} AS name FROM kinds {requested} \
         WHERE {active} AND kinds.namespace = 'default' AND kinds.user_id = ? \
         UNION ALL SELECT {name} AS name FROM kinds {requested} \
         WHERE {active} AND kinds.namespace = 'default' AND kinds.user_id = 0 \
         AND {PUBLIC_MODEL_POLICY} \
         AND NOT EXISTS (SELECT 1 FROM kinds AS earlier \
            WHERE {same_public_name} AND earlier.kind = 'Model' AND earlier.namespace = 'default' \
              AND earlier.user_id = 0 AND earlier.is_active = 1 AND earlier.id < kinds.id)"
    ));
    args.extend([user_id.to_string(), user_name.to_owned()]);
    if let Some(group) = group {
        sql.push_str(&format!(
            " UNION ALL SELECT {name} AS name FROM kinds {requested} \
             WHERE {active} AND kinds.namespace = ?"
        ));
        args.push(group.to_owned());
    }
    let shared = format!(
        " UNION ALL SELECT {name} AS name FROM resource_members AS member \
         USE INDEX (idx_resource_members_entity_lookup, idx_resource_members_resource_status) \
         INNER JOIN kinds ON kinds.id = member.resource_id {requested} \
         WHERE {active} AND kinds.user_id != 0 AND member.resource_type = 'Model' \
         AND member.status = 'approved'"
    );
    sql.push_str(&format!(
        "{shared} AND member.entity_type = 'user' AND member.entity_id = ?"
    ));
    args.push(user_id.to_string());
    if let Some(group) = group {
        sql.push_str(&format!(
            "{shared} AND member.entity_type = 'namespace' AND member.entity_id = ( \
             SELECT CAST(id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
             FROM namespace WHERE name = ? AND is_active = 1)"
        ));
        args.push(group.to_owned());
    }
    Ok((sql, args))
}

// Keep the public policy in MySQL so a rejected row never transfers its whitelist.
// Use JSON comparisons for literal booleans and a binary match for trimmed usernames.
const PUBLIC_MODEL_POLICY: &str = "
    NOT (JSON_EXTRACT(kinds.json, '$.spec.isVisible') <=> CAST('false' AS JSON))
    AND (
        NOT (JSON_EXTRACT(kinds.json, '$.spec.allowedUsersEnabled') <=> CAST('true' AS JSON))
        OR JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.allowedUsers')) NOT IN ('ARRAY', 'NULL')
        OR EXISTS (
            SELECT 1 FROM JSON_TABLE(
                CASE WHEN JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.allowedUsers')) = 'ARRAY'
                    THEN JSON_EXTRACT(kinds.json, '$.spec.allowedUsers')
                    ELSE JSON_ARRAY() END,
                '$[*]' COLUMNS(position FOR ORDINALITY)
            ) AS allowed_user
            WHERE JSON_TYPE(JSON_EXTRACT(kinds.json, CONCAT('$.spec.allowedUsers[', allowed_user.position - 1, ']'))) = 'STRING'
              AND CAST(NULLIF(REGEXP_REPLACE(
                  JSON_UNQUOTE(JSON_EXTRACT(kinds.json, CONCAT('$.spec.allowedUsers[', allowed_user.position - 1, ']'))),
                  '^[[:space:]]+|[[:space:]]+$', ''
              ), '') AS BINARY) = CAST(? AS BINARY)
        )
    )";
