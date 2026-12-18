// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeSet, HashMap, HashSet};

use super::model_binding::{MAX_BIND_MODEL_DEPTH, follow_model_bindings};
use super::*;

pub async fn executable_model_names<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    names: Vec<String>,
) -> MysqlResult<Vec<String>> {
    let models = load_execution_models(
        mysql,
        resolvers,
        redis,
        user_id,
        names.iter().cloned(),
        false,
    )
    .await?;
    let mut executable = Vec::new();
    for name in names {
        match follow_model_bindings(&name, |name| std::future::ready(Ok(models.get(&name)))).await {
            Ok(Some(model)) if model.json.0["hasExecutionEnv"].as_i64() == Some(1) => {
                executable.push(name);
            }
            Ok(_) | Err(ModelResolutionError::Invalid(_)) => {}
            Err(ModelResolutionError::Mysql(error)) => return Err(error),
        }
    }
    Ok(executable)
}

pub(super) async fn load_execution_models<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    names: impl IntoIterator<Item = String>,
    include_config: bool,
) -> MysqlResult<HashMap<String, KindRow>> {
    let mut pending = names.into_iter().collect::<BTreeSet<_>>();
    let mut visited = HashSet::new();
    let mut models = HashMap::new();
    let mut scope = ModelLookupScope {
        projection: if include_config {
            Projection::Execution
        } else {
            Projection::Binding
        },
        ..Default::default()
    };
    for _ in 0..=MAX_BIND_MODEL_DEPTH {
        if pending.is_empty() {
            break;
        }
        visited.extend(pending.iter().cloned());
        let batch =
            load_bound_models(mysql, resolvers, redis, user_id, pending, &mut scope).await?;
        pending = batch
            .values()
            .filter_map(bind_model_pointer)
            .filter(|name| !visited.contains(*name))
            .map(str::to_owned)
            .collect();
        models.extend(batch);
    }
    Ok(models)
}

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

    let bound = load_bound_models(
        mysql,
        resolvers,
        redis,
        user_id,
        missing,
        &mut ModelLookupScope::default(),
    )
    .await?;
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

#[derive(Default)]
struct ModelLookupScope {
    groups: Option<Vec<String>>,
    public_user_name: Option<Option<String>>,
    projection: Projection,
}

#[derive(Clone, Copy, Default)]
enum Projection {
    #[default]
    Policy,
    Binding,
    Execution,
}

impl Projection {
    fn columns(self) -> String {
        let json = match self {
            Self::Policy => {
                "JSON_OBJECT('spec', JSON_OBJECT('modelConfig', JSON_OBJECT( \
                'allowed_models', JSON_EXTRACT(kinds.json, '$.spec.modelConfig.allowed_models'))))"
            }
            Self::Binding => BINDING_JSON,
            Self::Execution => return KIND_COLUMNS.to_owned(),
        };
        KIND_COLUMNS.replace("kinds.json AS kinds_json", &format!("{json} AS kinds_json"))
    }
}

// Carry only the truthiness of env rather than provider configuration or credentials.
const BINDING_JSON: &str = "JSON_OBJECT(
    'hasExecutionEnv', COALESCE(
        JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.modelConfig.env')) = 'OBJECT'
        AND JSON_LENGTH(kinds.json, '$.spec.modelConfig.env') > 0, 0
    ),
    'spec', JSON_OBJECT(
    'allowedUsersEnabled', JSON_EXTRACT(kinds.json, '$.spec.allowedUsersEnabled'),
    'allowedUsers', JSON_EXTRACT(kinds.json, '$.spec.allowedUsers'),
    'modelConfig', JSON_OBJECT(
        'bind_model', JSON_EXTRACT(kinds.json, '$.spec.modelConfig.bind_model'),
        'env', CASE JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.modelConfig.env'))
            WHEN 'OBJECT' THEN JSON_LENGTH(kinds.json, '$.spec.modelConfig.env') > 0
            WHEN 'ARRAY' THEN JSON_LENGTH(kinds.json, '$.spec.modelConfig.env') > 0
            WHEN 'STRING' THEN LENGTH(JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.modelConfig.env'))) > 0
            WHEN 'BOOLEAN' THEN JSON_EXTRACT(kinds.json, '$.spec.modelConfig.env') = CAST('true' AS JSON)
            WHEN 'INTEGER' THEN JSON_EXTRACT(kinds.json, '$.spec.modelConfig.env') <> CAST('0' AS JSON)
            WHEN 'DOUBLE' THEN JSON_EXTRACT(kinds.json, '$.spec.modelConfig.env') <> CAST('0' AS JSON)
            ELSE 0 END
    )))";

const REQUESTED_NAMES: &str = "JSON_TABLE(?, '$[*]' COLUMNS( \
    name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci PATH '$'))";

async fn model_lookup(
    mysql: &MysqlService,
    names: &[String],
    filters: &str,
    projection: Projection,
) -> MysqlResult<Vec<NamedKindRow>> {
    let columns = projection.columns();
    let statement = format!(
        "SELECT requested.name, {columns} FROM {REQUESTED_NAMES} AS requested \
         JOIN kinds ON kinds.name = requested.name \
         WHERE kinds.kind = 'Model' AND kinds.is_active = 1 AND {filters} ORDER BY kinds.id"
    );
    decode_model_rows(mysql.fetch_all(statement, (Json(names),)).await?)
}

async fn group_model_lookup(
    mysql: &MysqlService,
    names: &[String],
    groups: &[String],
    projection: Projection,
) -> MysqlResult<Vec<NamedKindRow>> {
    // Join on the full name/namespace key. An IN filter applied after the name
    // lookup reads every unrelated group's copy of the same model name.
    let columns = projection.columns();
    let statement = format!(
        "SELECT requested.name, {columns} FROM {REQUESTED_NAMES} AS requested \
         CROSS JOIN {REQUESTED_NAMES} AS authorized_group \
         STRAIGHT_JOIN kinds FORCE INDEX (idx_kinds_name_kind_ns_active) \
         ON kinds.name = requested.name AND kinds.namespace = authorized_group.name \
         AND kinds.kind = 'Model' AND kinds.is_active = 1 ORDER BY kinds.id"
    );
    decode_model_rows(
        mysql
            .fetch_all(statement, (Json(names), Json(groups)))
            .await?,
    )
}

async fn shared_model_lookup(
    mysql: &MysqlService,
    names: &[String],
    recipient: &str,
    projection: Projection,
) -> MysqlResult<Vec<NamedKindRow>> {
    let columns = projection.columns();
    let statement = format!(
        "SELECT requested.name, {columns} FROM resource_members AS member \
         USE INDEX (idx_resource_members_entity_lookup, idx_resource_members_resource_status) \
         JOIN kinds ON kinds.id = member.resource_id \
         JOIN {REQUESTED_NAMES} AS requested ON kinds.name = requested.name \
         WHERE member.resource_type = 'Model' AND member.status = 'approved' AND {recipient} \
         AND kinds.kind = 'Model' AND kinds.is_active = 1 AND kinds.user_id != 0 ORDER BY kinds.id"
    );
    decode_model_rows(mysql.fetch_all(statement, (Json(names),)).await?)
}

fn decode_model_rows(rows: Vec<MysqlRow>) -> MysqlResult<Vec<NamedKindRow>> {
    rows.into_iter()
        .map(|row| {
            Ok(NamedKindRow {
                requested_name: row.get_at::<String>(0)?,
                kind: KindRow::from_mysql_row(row)?,
            })
        })
        .collect()
}

async fn load_bound_models<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    names: BTreeSet<String>,
    scope: &mut ModelLookupScope,
) -> MysqlResult<HashMap<String, KindRow>> {
    let mut pending: Vec<_> = names
        .into_iter()
        .filter(|name| name.chars().take(101).count() <= 100)
        .collect();
    let mut models = HashMap::new();
    let projection = scope.projection;
    if user_id != 0 && !pending.is_empty() {
        let filter = format!("kinds.user_id = {user_id}");
        collect(mysql, &filter, &mut pending, &mut models, projection).await?;
    }
    if !pending.is_empty() {
        let user = quote_sql_literal(&user_id.to_string());
        let recipient = format!("member.entity_type = 'user' AND member.entity_id = {user}");
        let rows = shared_model_lookup(mysql, &pending, &recipient, projection).await?;
        collect_rows(rows, &mut pending, &mut models);
    }
    if !pending.is_empty() {
        if scope.groups.is_none() {
            scope.groups = Some(model_group_names(mysql, resolvers, redis, user_id).await?);
        }
        let groups = scope.groups.as_deref().unwrap_or_default();
        if !groups.is_empty() {
            let rows = group_model_lookup(mysql, &pending, groups, projection).await?;
            collect_rows(rows, &mut pending, &mut models);
            if !pending.is_empty() {
                let group_ids = namespace_ids_by_names_statement(groups);
                let recipient = format!(
                    "member.entity_type = 'namespace' AND member.entity_id IN ( \
                     SELECT CAST(scope.namespace_id AS CHAR CHARACTER SET utf8mb4) \
                     COLLATE utf8mb4_unicode_ci FROM ({group_ids}) AS scope)"
                );
                let rows = shared_model_lookup(mysql, &pending, &recipient, projection).await?;
                collect_rows(rows, &mut pending, &mut models);
            }
        }
    }
    if !pending.is_empty() {
        // Bound-model policy is read even if the caller cannot execute that public Model.
        for row in visible_public_rows(mysql, scope, user_id, &pending).await? {
            models.entry(row.requested_name).or_insert(row.kind);
        }
    }
    Ok(models)
}

async fn model_group_names<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
) -> MysqlResult<Vec<String>> {
    use crate::permissions::{effective_roles_in_groups, iter_user_groups_with_roles};

    #[derive(FromMysqlRow)]
    struct GroupName {
        name: String,
    }

    let roles =
        iter_user_groups_with_roles(mysql, &resolvers.for_execution(), redis, user_id).await?;
    if roles.is_empty() {
        return Ok(Vec::new());
    }
    // Only look up descendants of grants the caller actually holds. Group names
    // can contain LIKE metacharacters; escape them before adding the prefix wildcard.
    let filters = roles
        .iter()
        .map(|entry| {
            let name = &entry.group_name;
            let prefix = name
                .replace('!', "!!")
                .replace('%', "!%")
                .replace('_', "!_");
            format!(
                "name = {} OR name LIKE {} ESCAPE '!'",
                quote_sql_literal(name),
                quote_sql_literal(&format!("{prefix}/%")),
            )
        })
        .collect::<Vec<_>>()
        .join(" OR ");
    let rows: Vec<GroupName> = mysql
        .fetch_all(
            format!("SELECT name FROM namespace WHERE is_active = 1 AND ({filters})"),
            (),
        )
        .await?;
    let names = rows.into_iter().map(|row| row.name).collect::<Vec<_>>();
    Ok(effective_roles_in_groups(&roles, &names)
        .into_iter()
        .map(|(name, _)| name)
        .collect())
}

async fn visible_public_rows(
    mysql: &MysqlService,
    scope: &mut ModelLookupScope,
    user_id: i64,
    pending: &[String],
) -> MysqlResult<Vec<NamedKindRow>> {
    let mut rows = model_lookup(
        mysql,
        pending,
        "kinds.user_id = 0 AND kinds.namespace = 'default'",
        scope.projection,
    )
    .await?;
    if !rows.is_empty() && !matches!(scope.projection, Projection::Policy) {
        if scope.public_user_name.is_none() {
            scope.public_user_name = Some(
                crate::user_reader::user_entity_by_id(mysql, user_id)
                    .await?
                    .map(|user| user.user_name),
            );
        }
        let user_name = scope
            .public_user_name
            .as_ref()
            .and_then(|name| name.as_deref());
        let mut checked = HashSet::new();
        rows.retain(|row| {
            checked.insert(row.requested_name.clone()) && allowed_public_model(&row.kind, user_name)
        });
    }
    Ok(rows)
}

async fn collect(
    mysql: &MysqlService,
    filters: &str,
    pending: &mut Vec<String>,
    models: &mut HashMap<String, KindRow>,
    projection: Projection,
) -> MysqlResult<()> {
    let rows = model_lookup(mysql, pending, filters, projection).await?;
    collect_rows(rows, pending, models);
    Ok(())
}

fn collect_rows(
    rows: Vec<NamedKindRow>,
    pending: &mut Vec<String>,
    models: &mut HashMap<String, KindRow>,
) {
    for row in rows {
        models.entry(row.requested_name).or_insert(row.kind);
    }
    pending.retain(|name| !models.contains_key(name));
}
