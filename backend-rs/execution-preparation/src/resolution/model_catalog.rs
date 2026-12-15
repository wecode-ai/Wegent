// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeSet, HashMap, HashSet};

use super::*;

/// Intersect Bot restrictions using one batch of bound-model names per lookup scope.
pub async fn team_model_overrides<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    bots: &[KindRow],
) -> MysqlResult<Option<HashSet<String>>> {
    let mut missing = BTreeSet::new();
    let mut allowed: Option<HashSet<String>> = None;
    let mut unresolved = Vec::new();
    let mut visited = HashSet::new();
    for bot in bots {
        if !visited.insert(bot.id) {
            continue;
        }
        let spec = &bot.json.0["spec"];
        let config = &spec["agent_config"];
        if let Some(value) = explicit_allowed_models(config) {
            if intersect(&mut allowed, value) {
                return Ok(allowed);
            }
        } else {
            let names = bound_model_names(spec, config);
            missing.extend(names.iter().cloned());
            unresolved.push(names);
        }
    }

    let bound = load_bound_models(mysql, resolvers, redis, user_id, missing).await?;
    visited.clear();
    for names in unresolved {
        if let Some((id, value)) = names
            .iter()
            .filter_map(|name| bound.get(name))
            .find_map(|model| bound_allowed_models(model).map(|value| (model.id, value)))
            && visited.insert(id)
            && intersect(&mut allowed, value)
        {
            break;
        }
    }
    Ok(allowed)
}

fn intersect(allowed: &mut Option<HashSet<String>>, value: &Value) -> bool {
    if let Some(mut names) = allowed_model_names(Some(value)) {
        match allowed {
            Some(current) => {
                if names.capacity() < current.capacity() {
                    std::mem::swap(current, &mut names);
                }
                current.retain(|name| names.contains(name));
            }
            None => *allowed = Some(names),
        }
    }
    allowed.as_ref().is_some_and(HashSet::is_empty)
}

async fn load_bound_models<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    names: BTreeSet<String>,
) -> MysqlResult<HashMap<String, KindRow>> {
    let mut pending: Vec<_> = names.into_iter().collect();
    let mut models = HashMap::new();
    if user_id != 0 && !pending.is_empty() {
        let statement = model_named_personal_statement(&pending, user_id);
        collect(mysql, &statement, &mut pending, &mut models).await?;
    }
    if !pending.is_empty() {
        let user = quote_sql_literal(&user_id.to_string());
        let statement = referenced_models(
            &pending,
            &format!("member.entity_type = 'user' AND member.entity_id = {user}"),
        );
        collect(mysql, &statement, &mut pending, &mut models).await?;
    }
    if !pending.is_empty() {
        let groups = bound_model_groups(mysql, resolvers, redis, user_id, &pending).await?;
        if !groups.is_empty() {
            let statement = model_named_group_statement(&pending, &groups);
            collect(mysql, &statement, &mut pending, &mut models).await?;
            if !pending.is_empty() {
                let group_ids = namespace_ids_by_names_statement(&groups);
                let statement = referenced_models(
                    &pending,
                    &format!(
                        "member.entity_type = 'namespace' AND member.entity_id IN ( \
                     SELECT CAST(scope.namespace_id AS CHAR CHARACTER SET utf8mb4) \
                     COLLATE utf8mb4_unicode_ci FROM ({group_ids}) AS scope)"
                    ),
                );
                collect(mysql, &statement, &mut pending, &mut models).await?;
            }
        }
    }
    if !pending.is_empty() {
        // Bound-model policy is read even if the caller cannot execute that public Model.
        let statement = model_named_public_statement(&pending);
        collect(mysql, &statement, &mut pending, &mut models).await?;
    }
    Ok(models)
}

#[derive(FromMysqlRow)]
struct GroupName {
    name: String,
}

async fn bound_model_groups<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    names: &[String],
) -> MysqlResult<Vec<String>> {
    let names = names
        .iter()
        .map(|name| quote_sql_literal(name))
        .collect::<Vec<_>>()
        .join(", ");
    let matches =
        format!("kinds.kind = 'Model' AND kinds.is_active IS TRUE AND kinds.name IN ({names})");
    let rows: Vec<GroupName> = mysql.fetch_all(format!(
        "SELECT scope.name FROM kinds INNER JOIN namespace AS scope ON scope.name = kinds.namespace \
         WHERE {matches} AND scope.is_active IS TRUE AND scope.name != 'default' \
         UNION SELECT scope.name FROM kinds \
         INNER JOIN resource_members AS member ON member.resource_id = kinds.id \
         INNER JOIN namespace AS scope ON scope.id = CAST(member.entity_id AS UNSIGNED) \
         AND member.entity_id = CAST(scope.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
         WHERE {matches} AND kinds.user_id != 0 AND member.resource_type = 'Model' \
         AND member.entity_type = 'namespace' AND member.status = 'approved' AND scope.is_active IS TRUE"
    ), ()).await?;
    let names = rows.into_iter().map(|row| row.name).collect::<Vec<_>>();
    Ok(crate::permissions::effective_roles_for_names(
        mysql,
        &resolvers.for_execution(),
        redis,
        user_id,
        &names,
        true,
    )
    .await?
    .into_iter()
    .map(|(name, _)| name)
    .collect())
}

fn referenced_models(names: &[String], scope: &str) -> String {
    named_kind_rows_statement(
        names,
        &format!(
            "kinds.kind = 'Model' AND kinds.user_id != 0 AND EXISTS ( \
         SELECT 1 FROM resource_members AS member WHERE member.resource_type = 'Model' \
         AND member.resource_id = kinds.id AND member.status = 'approved' AND {scope})"
        ),
    )
}

async fn collect(
    mysql: &MysqlService,
    statement: &str,
    pending: &mut Vec<String>,
    models: &mut HashMap<String, KindRow>,
) -> MysqlResult<()> {
    for row in named_kind_rows(mysql, statement, Vec::new()).await? {
        models.entry(row.requested_name).or_insert(row.kind);
    }
    pending.retain(|name| !models.contains_key(name));
    Ok(())
}
