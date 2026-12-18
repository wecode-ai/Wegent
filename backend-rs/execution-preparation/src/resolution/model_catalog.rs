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
    let projection = if include_config {
        Projection::Execution
    } else {
        Projection::Binding
    };
    for _ in 0..=MAX_BIND_MODEL_DEPTH {
        if pending.is_empty() {
            break;
        }
        visited.extend(pending.iter().cloned());
        let batch =
            load_bound_models(mysql, resolvers, redis, user_id, pending, projection).await?;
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
        Projection::Policy,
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

#[derive(Clone, Copy)]
enum Projection {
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
const SMALL_NAMESPACE_SCOPE: usize = 32;

fn quoted_names<'a>(names: impl Iterator<Item = &'a str>) -> String {
    names.map(quote_sql_literal).collect::<Vec<_>>().join(", ")
}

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
    let columns = projection.columns();
    if groups.len() <= SMALL_NAMESPACE_SCOPE && names.len() <= SMALL_NAMESPACE_SCOPE {
        let group_names = quoted_names(groups.iter().map(String::as_str));
        let model_names = quoted_names(names.iter().map(String::as_str));
        let statement = format!(
            "WITH selected AS (SELECT DISTINCT id FROM kinds FORCE INDEX (idx_kinds_name_kind_ns_active) \
                 WHERE kind = 'Model' AND is_active = 1 AND name IN ({model_names}) \
                   AND namespace IN ({group_names})) \
             SELECT requested.name, {columns} FROM selected JOIN kinds ON kinds.id = selected.id \
             JOIN {REQUESTED_NAMES} AS requested ON kinds.name = requested.name ORDER BY kinds.id"
        );
        return decode_model_rows(mysql.fetch_all(statement, (Json(names),)).await?);
    }
    let statement = format!(
        "SELECT requested.name, {columns} FROM {REQUESTED_NAMES} AS requested \
         JOIN kinds ON kinds.name = requested.name \
         JOIN {REQUESTED_NAMES} AS authorized_group ON kinds.namespace = authorized_group.name \
         WHERE kinds.kind = 'Model' AND kinds.is_active = 1 ORDER BY kinds.id"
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
    projection: Projection,
) -> MysqlResult<HashMap<String, KindRow>> {
    let mut pending: Vec<_> = names
        .into_iter()
        .filter(|name| name.chars().take(101).count() <= 100)
        .collect();
    let mut models = HashMap::new();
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
        let groups = model_group_names(mysql, resolvers, redis, user_id, &pending).await?;
        if !groups.is_empty() {
            let rows = group_model_lookup(mysql, &pending, &groups, projection).await?;
            collect_rows(rows, &mut pending, &mut models);
            if !pending.is_empty() {
                let group_ids = namespace_ids_by_names_statement(&groups);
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
        for row in visible_public_rows(mysql, projection, user_id, &pending).await? {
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
    pending: &[String],
) -> MysqlResult<Vec<String>> {
    use crate::permissions::effective_roles_for_names;

    #[derive(FromMysqlRow)]
    struct GroupName {
        name: String,
    }

    let statement = match model_namespace_scope(mysql, resolvers, user_id).await? {
        Some(scopes) if scopes.is_empty() => return Ok(Vec::new()),
        Some(scopes) => scoped_model_namespaces_statement(&scopes, pending),
        None => model_namespaces_statement(),
    };
    let rows: Vec<GroupName> = mysql.fetch_all(statement, (Json(pending),)).await?;
    let names = rows.into_iter().map(|row| row.name).collect::<Vec<_>>();
    Ok(effective_roles_for_names(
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

#[derive(FromMysqlRow)]
struct GroupScope {
    id: i64,
    name: String,
}

/// A small direct-grant scope avoids enumerating unrelated copies of a common model name.
/// Entity grants and broad direct scopes use the model-name index to scope authorization.
async fn model_namespace_scope<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    user_id: i64,
) -> MysqlResult<Option<Vec<GroupScope>>> {
    #[derive(FromMysqlRow)]
    struct Grant {
        name: Option<String>,
    }
    let entity_types = resolvers
        .types()
        .map(quote_sql_literal)
        .collect::<Vec<_>>()
        .join(", ");
    let entity_probe = if entity_types.is_empty() {
        String::new()
    } else {
        format!(
            " UNION ALL SELECT NULL AS name FROM DUAL WHERE EXISTS (SELECT 1 \
             FROM resource_members AS grant_row FORCE INDEX (idx_resource_members_type_status) \
             WHERE grant_row.entity_type IN ({entity_types}) \
               AND grant_row.resource_type = 'Namespace' AND grant_row.status = 'approved')"
        )
    };
    let sql = format!(
        "(SELECT scope.name FROM resource_members AS grant_row USE INDEX (idx_resource_members_entity_lookup) \
           JOIN namespace AS scope ON scope.id = grant_row.resource_id \
           WHERE grant_row.entity_type = 'user' AND grant_row.entity_id = ? \
               AND grant_row.resource_type = 'Namespace' AND grant_row.status = 'approved' \
               AND scope.is_active = 1 LIMIT {}){entity_probe}",
        SMALL_NAMESPACE_SCOPE + 1,
    );
    let grants: Vec<Grant> = mysql.fetch_all(sql, (user_id.to_string(),)).await?;
    if grants.len() > SMALL_NAMESPACE_SCOPE || grants.iter().any(|grant| grant.name.is_none()) {
        return Ok(None);
    }
    if grants.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let scope = grants
        .iter()
        .filter_map(|grant| grant.name.as_deref())
        .map(|name| {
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
    let scopes: Vec<GroupScope> = mysql
        .fetch_all(
            format!(
                "SELECT id, name FROM namespace WHERE is_active = 1 AND ({scope}) LIMIT {}",
                SMALL_NAMESPACE_SCOPE + 1
            ),
            (),
        )
        .await?;
    Ok((scopes.len() <= SMALL_NAMESPACE_SCOPE).then_some(scopes))
}

fn scoped_model_namespaces_statement(scopes: &[GroupScope], pending: &[String]) -> String {
    let ids = scopes
        .iter()
        .map(|scope| scope.id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let direct = if pending.len() <= SMALL_NAMESPACE_SCOPE {
        let names = quoted_names(scopes.iter().map(|scope| scope.name.as_str()));
        let models = quoted_names(pending.iter().map(String::as_str));
        format!(
            "SELECT allowed.name FROM kinds FORCE INDEX (idx_kinds_name_kind_ns_active) \
             STRAIGHT_JOIN allowed ON allowed.name = kinds.namespace \
             WHERE kinds.kind = 'Model' AND kinds.is_active = 1 \
               AND kinds.name IN ({models}) AND kinds.namespace IN ({names})"
        )
    } else {
        "SELECT allowed.name FROM allowed STRAIGHT_JOIN kinds FORCE INDEX (ix_kinds_kind_ns_active) \
             ON kinds.namespace = allowed.name AND kinds.kind = 'Model' AND kinds.is_active = 1 \
             JOIN requested ON kinds.name = requested.name".to_owned()
    };
    format!(
        "WITH allowed AS (SELECT DISTINCT id, name FROM namespace WHERE is_active = 1 AND id IN ({ids})), \
              requested AS (SELECT name FROM {REQUESTED_NAMES} AS names) \
         {direct} \
         UNION SELECT allowed.name FROM allowed \
            JOIN resource_members AS member USE INDEX (idx_resource_members_entity_lookup, idx_resource_members_resource_status) \
                ON member.entity_type = 'namespace' AND member.resource_type = 'Model' \
                AND member.status = 'approved' AND member.entity_id = \
                    CAST(allowed.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
            JOIN kinds ON kinds.id = member.resource_id JOIN requested ON kinds.name = requested.name \
            WHERE kinds.kind = 'Model' AND kinds.is_active = 1 AND kinds.user_id != 0"
    )
}

fn model_namespaces_statement() -> String {
    // Authorize only namespaces that own or receive an active requested Model.
    // The permission reader includes ancestors and registered entity grants.
    format!(
        "WITH matching AS (SELECT DISTINCT kinds.id, kinds.namespace, kinds.user_id \
                    FROM {REQUESTED_NAMES} AS requested JOIN kinds ON kinds.name = requested.name \
                    WHERE kinds.kind = 'Model' AND kinds.is_active = 1) \
                 SELECT scope.name FROM matching JOIN namespace AS scope ON scope.name = matching.namespace \
                    WHERE scope.is_active = 1 \
                 UNION SELECT scope.name FROM matching \
                    JOIN resource_members AS member ON member.resource_id = matching.id \
                    JOIN namespace AS scope ON scope.id = CAST(member.entity_id AS UNSIGNED) \
                        AND CAST(scope.id AS CHAR CHARACTER SET utf8mb4) \
                        COLLATE utf8mb4_unicode_ci = member.entity_id \
                    WHERE matching.user_id != 0 AND member.resource_type = 'Model' \
                        AND member.entity_type = 'namespace' AND member.status = 'approved' \
                        AND scope.is_active = 1"
    )
}

async fn visible_public_rows(
    mysql: &MysqlService,
    projection: Projection,
    user_id: i64,
    pending: &[String],
) -> MysqlResult<Vec<NamedKindRow>> {
    const PUBLIC_SCOPE: &str = "kinds.user_id = 0 AND kinds.namespace = 'default'";
    if matches!(projection, Projection::Policy) {
        return model_lookup(mysql, pending, PUBLIC_SCOPE, projection).await;
    }
    let columns = projection.columns().replace(
        "kinds.json AS kinds_json",
        "JSON_REMOVE(kinds.json, '$.spec.allowedUsers', '$.spec.allowedUsersEnabled') AS kinds_json",
    );
    let statement = format!(
        "SELECT requested.name, {columns} FROM {REQUESTED_NAMES} AS requested \
         JOIN kinds ON kinds.id = (SELECT earlier.id FROM kinds AS earlier \
             WHERE earlier.name = requested.name AND earlier.kind = 'Model' \
               AND earlier.is_active = 1 AND earlier.user_id = 0 AND earlier.namespace = 'default' \
             ORDER BY earlier.id LIMIT 1) \
         WHERE EXISTS (SELECT 1 FROM public_model_audience AS audience \
             WHERE audience.model_id = kinds.id AND audience.audience IN ('', \
                 CAST((SELECT user_name FROM users WHERE id = ?) AS BINARY))) ORDER BY kinds.id"
    );
    decode_model_rows(mysql.fetch_all(statement, (Json(pending), user_id)).await?)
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
