// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, HashSet, btree_map::Entry};

use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json, Mysql};
use brz_redis::Redis;

use super::models::is_public_model_visible;

#[derive(FromMysqlRow)]
struct ModelCandidate {
    id: i32,
    name: String,
    policy: Option<Json<serde_json::Value>>,
}

/// Discover model names accepted by an explicit Responses override.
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
        // A public namespace lets callers discover its agents. Execution still
        // requires an effective group role to resolve group-owned models.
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
    let (sql, args) = catalog_query(user_id, group, allowed)?;
    let rows: Vec<ModelCandidate> = mysql.fetch_all(sql, args).await?;
    Ok(select_models(rows, user_name, allowed))
}

fn catalog_query(
    user_id: i32,
    group: Option<&str>,
    allowed: Option<&HashSet<String>>,
) -> serde_json::Result<(String, Vec<String>)> {
    let mut sql = String::new();
    let mut args = Vec::new();
    let (name, requested) = if let Some(allowed) = allowed {
        sql.push_str(
            "WITH requested AS (SELECT candidate.name FROM JSON_TABLE(?, '$[*]' COLUMNS( \
             name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci PATH '$' \
             )) AS candidate) ",
        );
        args.push(serde_json::to_string(allowed)?);
        // Preserve the caller's usable override ID when MySQL resolves its spelling
        // to a differently cased resource name.
        (
            "requested.name",
            "INNER JOIN requested ON requested.name = kinds.name",
        )
    } else {
        ("kinds.name", "")
    };
    let active = "kinds.kind = 'Model' AND kinds.is_active IS TRUE";
    sql.push_str(&format!(
        "SELECT kinds.id, {name} AS name, CASE WHEN kinds.user_id = 0 THEN JSON_OBJECT('spec', JSON_OBJECT( \
         'isVisible', JSON_EXTRACT(kinds.json, '$.spec.isVisible'), \
         'allowedUsersEnabled', JSON_EXTRACT(kinds.json, '$.spec.allowedUsersEnabled'), \
         'allowedUsers', JSON_EXTRACT(kinds.json, '$.spec.allowedUsers'))) END AS policy \
         FROM kinds {requested} WHERE {active} AND kinds.namespace = 'default' AND kinds.user_id IN (0, ?) "
    ));
    args.push(user_id.to_string());
    if let Some(group) = group {
        sql.push_str(&format!(
            "UNION ALL SELECT kinds.id, {name} AS name, NULL AS policy FROM kinds {requested} \
             WHERE {active} AND kinds.namespace = ? "
        ));
        args.push(group.to_owned());
    }
    sql.push_str(&format!(
        "UNION ALL SELECT kinds.id, {name} AS name, NULL AS policy \
         FROM resource_members AS member INNER JOIN kinds ON kinds.id = member.resource_id {requested} \
         WHERE {active} AND kinds.user_id != 0 AND member.resource_type = 'Model' \
         AND member.status = 'approved' AND ((member.entity_type = 'user' AND member.entity_id = ?)"
    ));
    args.push(user_id.to_string());
    if let Some(group) = group {
        sql.push_str(
            " OR (member.entity_type = 'namespace' AND member.entity_id IN ( \
             SELECT CAST(id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
             FROM namespace WHERE name = ? AND is_active IS TRUE))",
        );
        args.push(group.to_owned());
    }
    sql.push(')');
    Ok((sql, args))
}

fn select_models(
    candidates: Vec<ModelCandidate>,
    user_name: &str,
    allowed: Option<&HashSet<String>>,
) -> Vec<String> {
    let mut selected: BTreeMap<_, (i32, Option<Json<serde_json::Value>>)> = BTreeMap::new();
    for ModelCandidate { id, name, policy } in candidates {
        // MySQL's collation can match IDs which differ from the allowlist by case.
        if name.is_empty()
            || name.contains('#')
            || allowed.is_some_and(|names| !names.contains(&name))
        {
            continue;
        }
        // A visible personal or group model can share a name with a public model.
        match selected.entry(name) {
            Entry::Vacant(entry) => {
                entry.insert((id, policy));
            }
            Entry::Occupied(mut entry)
                if (policy.is_some(), id) < (entry.get().1.is_some(), entry.get().0) =>
            {
                entry.insert((id, policy));
            }
            Entry::Occupied(_) => {}
        }
    }
    selected
        .into_iter()
        .filter_map(|(name, (_, policy))| {
            let visible = policy.is_none_or(|policy| {
                is_public_model_visible(&policy.0)
                    && wegent_access::public_models::allowed_for_user_name(
                        &OpaqueJson::from(policy.0),
                        Some(user_name),
                    )
            });
            visible.then_some(name)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lists_only_visible_allowed_model_names() {
        let row = |id, name: &str, policy| ModelCandidate {
            id,
            name: name.into(),
            policy,
        };
        let restricted = || {
            Some(Json(json!({
                "spec": {"allowedUsersEnabled": true, "allowedUsers": ["another-user"]}
            })))
        };
        let rows = vec![
            row(1, "own-model", restricted()),
            row(2, "own-model", None),
            row(3, "restricted-model", restricted()),
            row(
                4,
                "hidden-model",
                Some(Json(json!({"spec": {"isVisible": false}}))),
            ),
            row(5, "public-model", Some(Json(json!({})))),
            row(6, "not-allowed", None),
            row(7, "Public-Model", None),
        ];
        let allowed = [
            "own-model",
            "restricted-model",
            "hidden-model",
            "public-model",
        ]
        .map(str::to_owned)
        .into_iter()
        .collect();
        assert_eq!(
            select_models(rows, "caller", Some(&allowed)),
            ["own-model", "public-model"],
        );
    }
}
