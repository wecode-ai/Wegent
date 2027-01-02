// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A builtin install repairs only aliases of the one catalog row locked by slug.
use super::*;
use crate::plugins_installed::write_coordination::{
    business_revision, coordination_error, installation_write_revision,
};
use crate::sql_support::id_in_clause;
use brz_mysql::{FromMysqlRow, Json};
use std::collections::BTreeSet;

struct Alias<'a> {
    row: &'a InstalledKindRow,
    key: String,
    market: String,
    plugin: Option<i64>,
    release: Option<i64>,
}

impl<'a> Alias<'a> {
    fn candidate(row: &'a InstalledKindRow, target: &PluginRow) -> Option<Self> {
        if !row.is_active {
            return None;
        }
        let doc = row.json.0.to_value();
        if !candidate_for(&doc, target) {
            return None;
        }
        Some(Self {
            row,
            key: source_str(&doc, "pluginKey").trim().to_owned(),
            market: source_str(&doc, "marketplace").trim().to_lowercase(),
            plugin: doc["spec"]["pluginId"].as_i64(),
            release: doc["spec"]["releaseId"].as_i64(),
        })
    }
}

#[derive(FromMysqlRow)]
struct Previous {
    id: i64,
    name: String,
    slug: String,
}

async fn previous_plugins(
    query: &mut impl MysqlExecutor,
    aliases: &[Alias<'_>],
    target: i64,
) -> MysqlResult<HashMap<i64, Previous>> {
    let ids: BTreeSet<_> = aliases
        .iter()
        .filter_map(|a| a.plugin)
        .filter(|&id| id != target)
        .collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let (filter, args) = id_in_clause("id", &ids.into_iter().collect::<Vec<_>>());
    let rows: Vec<Previous> = query
        .fetch_all(
            format!("SELECT id,name,slug FROM plugins WHERE {filter}"),
            args,
        )
        .await?;
    Ok(rows.into_iter().map(|p| (p.id, p)).collect())
}

// The target is already authorized. Only a newer accessible match can
// outrank it, including listings in another namespace with the same slug.
async fn preferred_target<Q, R>(
    mysql: &mut Q,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user: i64,
    target: i64,
    alias: &Alias<'_>,
) -> MysqlResult<bool>
where
    Q: MysqlExecutor + crate::permissions::EntityQuery,
    R: brz_redis::Redis,
{
    use crate::plugins_marketplace::db::UserRepository;
    let key = alias.key.as_str();
    let mut newer: Vec<PluginRow> = mysql
        .fetch_all(
            format!(
                "SELECT {PLUGIN_COLUMNS} FROM plugins WHERE status='published' AND id>? \
                 AND visibility IN ('personal','workspace','public') AND (name=? OR slug=?)"
            ),
            (target, key, key),
        )
        .await?;
    newer.retain(|p| {
        alias.market.is_empty() || marketplace_name_for_visibility(&p.visibility) == alias.market
    });
    if newer.is_empty() {
        return Ok(true);
    }
    if newer
        .iter()
        .any(|p| p.visibility == "public" || p.owner_user_id == user)
    {
        return Ok(false);
    }
    let ids: Vec<_> = newer.iter().map(|p| p.id).collect();
    let grants = UserRepository::list_plugin_grants_on(mysql, &ids).await?;
    let context = if grants.values().flatten().any(|g| g.entity_type != "user") {
        load_access_context_on(mysql, redis, resolvers, user, &grants).await?
    } else {
        None
    };
    Ok(!newer.iter().any(|p| {
        can_access_plugin(
            p,
            Some(user),
            grants.get(&p.id).map(Vec::as_slice).unwrap_or_default(),
            context.as_ref(),
        )
    }))
}

/// An explicit valid identity wins before a key-based search. Stale IDs
/// require at most two keys (name and slug) and two marketplace scopes.
async fn matched_aliases<'a, Q, R>(
    mysql: &mut Q,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user: i64,
    target: &PluginRow,
    aliases: Vec<Alias<'a>>,
) -> MysqlResult<Vec<Alias<'a>>>
where
    Q: MysqlExecutor + crate::permissions::EntityQuery,
    R: brz_redis::Redis,
{
    let prior = previous_plugins(mysql, &aliases, target.id).await?;
    let mut accepted = Vec::new();
    let mut matches = HashMap::new();
    for mut alias in aliases {
        if alias.plugin == Some(target.id) {
            accepted.push(alias);
            continue;
        }
        let key = alias.key.to_lowercase();
        if let Some(plugin) = alias.plugin.and_then(|id| prior.get(&id)) {
            if plugin.name.to_lowercase() == key || plugin.slug.to_lowercase() == key {
                continue;
            }
        } else {
            alias.plugin = None;
        }
        if !alias.market.is_empty()
            && alias.market != marketplace_name_for_visibility(&target.visibility)
        {
            continue;
        }
        let identity = (key, alias.market.clone());
        let matched = if let Some(&matched) = matches.get(&identity) {
            matched
        } else {
            let matched =
                preferred_target(mysql, redis, resolvers, user, target.id, &alias).await?;
            matches.insert(identity, matched);
            matched
        };
        if matched {
            accepted.push(alias);
        }
    }
    Ok(accepted)
}

async fn keeper(
    query: &mut impl MysqlExecutor,
    aliases: &[Alias<'_>],
    target: i64,
) -> MysqlResult<usize> {
    #[derive(FromMysqlRow)]
    struct Release {
        id: i64,
        plugin_id: i64,
    }
    let ids: BTreeSet<_> = aliases.iter().filter_map(|a| a.release).collect();
    let mut owners = HashMap::new();
    if !ids.is_empty() {
        let (filter, args) = id_in_clause("id", &ids.into_iter().collect::<Vec<_>>());
        let rows: Vec<Release> = query
            .fetch_all(
                format!("SELECT id,plugin_id FROM plugin_releases WHERE {filter}"),
                args,
            )
            .await?;
        owners.extend(rows.into_iter().map(|r| (r.id, r.plugin_id)));
    }
    // _installed_kind_catalog_score prefers matching key, release ownership, then newest ID.
    aliases
        .iter()
        .enumerate()
        .max_by_key(|(_, a)| {
            let valid_release = a
                .release
                .and_then(|id| owners.get(&id))
                .is_some_and(|owner| Some(*owner) == a.plugin);
            (a.plugin == Some(target), valid_release, a.row.id)
        })
        .map(|(index, _)| index)
        .ok_or_else(|| coordination_error("plugin_write_conflict"))
}

/// Preserve both revision fences and update only the losing installation rows.
async fn deactivate(
    query: &mut impl MysqlExecutor,
    user: i64,
    aliases: &[Alias<'_>],
) -> MysqlResult<()> {
    let mut expected = Vec::with_capacity(aliases.len());
    let mut ids = Vec::with_capacity(aliases.len());
    for alias in aliases {
        let row = alias.row;
        let doc = row.json.0.to_value();
        expected.push((
            row.id,
            &row.name,
            business_revision(&doc)?,
            installation_write_revision(&doc)?,
        ));
        ids.push(row.id);
    }
    let result=query.execute(
        "UPDATE kinds k JOIN JSON_TABLE(?, '$[*]' COLUMNS( \
         kind_id BIGINT PATH '$[0]', kind_name VARCHAR(100) CHARACTER SET utf8mb4 PATH '$[1]', \
         rev BIGINT PATH '$[2]', write_rev BIGINT PATH '$[3]')) AS d ON k.id=d.kind_id \
         SET k.json=JSON_SET(k.json,'$.spec.enabled',CAST('false' AS JSON),'$.spec.installState','uninstalled', \
         '$.spec.revision',d.rev+1,'$.spec.writeRevision',d.write_rev), k.is_active=FALSE,k.updated_at=NOW() \
         WHERE k.user_id=? AND k.kind='InstalledPlugin' AND k.namespace='default' AND k.is_active=TRUE \
         AND CAST(CONVERT(k.name USING utf8mb4) AS BINARY)=CAST(d.kind_name AS BINARY) \
         AND COALESCE(JSON_EXTRACT(k.json,'$.spec.revision'),0)=d.rev \
         AND COALESCE(JSON_EXTRACT(k.json,'$.spec.writeRevision'),0)=d.write_rev",
        (Json(expected),user)).await?;
    if result.rows_affected != ids.len() as u64 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let (filter, args) = id_in_clause("installed_kind_id", &ids);
    query
        .execute(
            format!("DELETE FROM plugin_device_installations WHERE {filter}"),
            args,
        )
        .await?;
    Ok(())
}

pub(in crate::plugins_installed) async fn reconcile_target<Q, R>(
    mysql: &mut Q,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user: i64,
    target: &PluginRow,
    rows: &[InstalledKindRow],
) -> MysqlResult<bool>
where
    Q: MysqlExecutor + crate::permissions::EntityQuery,
    R: brz_redis::Redis,
{
    let candidates: Vec<_> = rows
        .iter()
        .filter_map(|row| Alias::candidate(row, target))
        .collect();
    if candidates.is_empty()
        || target.status != "published"
        || !matches!(
            target.visibility.as_str(),
            "personal" | "workspace" | "public"
        )
        || !plugin_can_access(mysql, redis, resolvers, target, user).await?
    {
        return Ok(false);
    }
    let mut aliases = matched_aliases(mysql, redis, resolvers, user, target, candidates).await?;
    let best = match aliases.len() {
        0 => return Ok(false),
        1 => 0,
        _ => keeper(mysql, &aliases, target.id).await?,
    };
    let winner = aliases.swap_remove(best);
    if !aliases.is_empty() {
        deactivate(mysql, user, &aliases).await?;
    }
    let changed = reconcile_installed_kind_catalog_ref(
        MatchContext::Confirmed(target),
        mysql,
        redis,
        resolvers,
        user,
        winner.row,
        &winner.key,
    )
    .await?;
    Ok(changed || !aliases.is_empty())
}
