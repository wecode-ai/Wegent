// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    conversion::{bot_keys, bot_spec},
    repository::BotRow,
    update::{bad, db, editable_bot},
};
use crate::{
    TeamsState,
    auth::SessionUser,
    http_compat::{FastApiError, validation::query_bool},
};
use brz_http_server::Query;
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use brz_redis::Redis;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use wegent_backend_persistence::{
    sql_support::{StatementArg, placeholders},
    transaction_outcome::{self, Completion},
};

#[derive(serde::Deserialize)]
struct DeleteQuery {
    force: Option<String>,
}

#[brz_http_server::delete("/api/bots/:bot_id", group = teams)]
async fn delete_bot(
    #[inject(state)] state: &TeamsState,
    #[auth] user: SessionUser,
    bot_id: i64,
    query: Query<DeleteQuery>,
) -> Result<Value, FastApiError> {
    let force = query
        .force
        .as_deref()
        .map(|v| query_bool("force", v))
        .transpose()?
        .unwrap_or(false);
    let caller = i64::from(user.id);
    let bot = editable_bot(state, caller, bot_id, None).await?;
    if !force {
        require_unused(state, caller, &bot).await?;
    }
    delete_components(state, &bot, caller).await?;
    Ok(json!({"message":"Bot deleted successfully"}))
}

#[derive(FromMysqlRow)]
struct DeletedGhost {
    id: i64,
    user_id: i64,
    namespace: String,
    name: String,
}

async fn delete_components(
    state: &TeamsState,
    bot: &BotRow,
    caller: i64,
) -> Result<(), FastApiError> {
    let (ghost, _, _) = bot_keys(&bot_spec(&bot.json.0));
    let (name, namespace) = ghost
        .filter(|(name, _)| !name.is_empty())
        .ok_or_else(FastApiError::unhandled)?;
    let deleted_ghost = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let removed = tx
                .execute(
                    "DELETE FROM kinds WHERE id=? AND user_id=? AND namespace=? AND name=? \
            AND kind='Bot' AND is_active=1 AND updated_at=?",
                    (
                        bot.id,
                        bot.user_id,
                        bot.namespace.as_str(),
                        bot.name.as_str(),
                        bot.updated_at,
                    ),
                )
                .await
                .map_err(db)?;
            if removed.rows_affected == 0 {
                return Err(FastApiError::not_found("Bot not found"));
            }
            let ghost = delete_ghost(tx, bot, caller, &name, &namespace).await?;
            Ok(Completion::Commit(ghost))
        },
        FastApiError::unhandled,
    )
    .await?;
    if let Some(redis) = &state.redis {
        let mut keys = crate::create::keys("Bot", bot.id, bot.user_id, &bot.namespace, &bot.name);
        if let Some(ghost) = deleted_ghost {
            keys.extend(crate::create::keys(
                "Ghost",
                ghost.id,
                ghost.user_id,
                &ghost.namespace,
                &ghost.name,
            ));
        }
        if let Err(error) = redis.del_many(keys).await {
            tracing::warn!(%error, "Bot and Ghost cache invalidation failed");
        }
    }
    Ok(())
}

async fn delete_ghost(
    tx: &mut impl MysqlTransaction,
    bot: &BotRow,
    caller: i64,
    name: &str,
    namespace: &str,
) -> Result<Option<DeletedGhost>, FastApiError> {
    // Lock the actual row so the deleted identity and cache keys agree,
    // including group Ghosts created by a different user.
    let mut sql = "SELECT id,user_id,namespace,name FROM kinds WHERE kind='Ghost' AND name=? AND namespace=? AND is_active=1".to_string();
    if bot.namespace.is_empty() || bot.namespace == "default" {
        sql.push_str(&format!(" AND user_id={caller}"));
    }
    sql.push_str(" LIMIT 1 FOR UPDATE");
    let ghost: Option<DeletedGhost> = tx
        .fetch_optional(sql, (name, namespace))
        .await
        .map_err(db)?;
    if let Some(row) = &ghost {
        tx.execute("DELETE FROM kinds WHERE id=? AND user_id=? AND namespace=? AND name=? AND kind='Ghost'", (row.id,row.user_id,row.namespace.as_str(),row.name.as_str())).await.map_err(db)?;
    }
    Ok(ghost)
}

#[derive(FromMysqlRow)]
struct Team {
    id: i64,
    name: String,
    namespace: String,
    is_public: i64,
}

async fn require_unused(state: &TeamsState, caller: i64, bot: &BotRow) -> Result<(), FastApiError> {
    // Match both fields on the same member, even when a Team has multiple Bots.
    let sql = "SELECT /*+ INDEX(t ix_kinds_user_kind_ns_active) */ t.id,t.name,t.namespace,IF(n.visibility='public',1,0) AS is_public FROM kinds t \
        LEFT JOIN namespace n ON t.namespace!='default' AND n.name=t.namespace AND n.is_active=1 \
        WHERE t.kind='Team' AND t.user_id=? AND t.is_active=1 AND \
        CASE WHEN JSON_CONTAINS(t.json->'$.spec.members',JSON_OBJECT('botRef',JSON_OBJECT('name',?,'namespace',?))) THEN 1 \
        WHEN ?='default' AND JSON_CONTAINS(t.json->'$.spec.members[*].botRef.name',JSON_QUOTE(?)) THEN \
        (SELECT 1 FROM JSON_TABLE(t.json,'$.spec.members[*].botRef' COLUMNS(\
         bot_name VARCHAR(255) PATH '$.name',bot_ns VARCHAR(255) PATH '$.namespace')) AS refs \
         WHERE BINARY refs.bot_name=? AND refs.bot_ns IS NULL LIMIT 1) ELSE 0 END=1";
    let teams: Vec<Team> = state
        .mysql
        .fetch_all(
            sql,
            (
                caller,
                bot.name.as_str(),
                bot.namespace.as_str(),
                bot.namespace.as_str(),
                bot.name.as_str(),
                bot.name.as_str(),
            ),
        )
        .await
        .map_err(db)?;
    if teams.is_empty() {
        return Ok(());
    }
    let count = running_count(state, caller, &teams).await?;
    if count > 0 {
        return Err(bad(format!(
            "Bot '{}' has {count} running task(s). Use force=true to delete anyway.",
            bot.name
        )));
    }
    let names = teams
        .iter()
        .map(|t| t.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Err(bad(format!(
        "Bot '{}' is being used in team(s): {names}. Please remove it from the team(s) first.",
        bot.name
    )))
}

#[derive(FromMysqlRow)]
struct Grant {
    scope_id: i64,
    owner: i64,
}

#[derive(Default)]
struct References<'a> {
    public: BTreeMap<&'a str, BTreeMap<&'a str, bool>>,
    private: Vec<(&'a str, &'a str, i64)>,
    personal: Vec<i64>,
    groups: BTreeMap<&'a str, i64>,
}

impl<'a> References<'a> {
    // All Teams in a private namespace share one candidate-owner set.
    // A personal Team has its own direct grants. Team ids are globally unique.
    fn collect(teams: &'a [Team]) -> Self {
        let mut refs = Self::default();
        for team in teams {
            if team.is_public != 0 {
                refs.public
                    .entry(&team.namespace)
                    .or_default()
                    .insert(&team.name, true);
                continue;
            }
            let scope_id = if team.namespace == "default" {
                refs.personal.push(team.id);
                team.id
            } else {
                *refs.groups.entry(&team.namespace).or_insert(team.id)
            };
            refs.private.push((&team.name, &team.namespace, scope_id));
        }
        refs
    }
}

// Each owner is routed once. The JSON object keys are scope ids, allowing a
// task's Team to check a grant without expanding every Team for every owner.
type OwnerScopes = BTreeMap<i64, BTreeMap<i64, bool>>;

async fn candidate_owners(
    state: &TeamsState,
    caller: i64,
    refs: &References<'_>,
) -> Result<OwnerScopes, FastApiError> {
    let personal = &refs.personal;
    let mut groups = vec![];
    for (&namespace, &id) in &refs.groups {
        let mut group = namespace;
        loop {
            groups.push((id, group));
            let Some((parent, _)) = group.rsplit_once('/') else {
                break;
            };
            group = parent;
        }
    }
    let mut queries = vec![];
    let mut args = vec![];
    if !personal.is_empty() {
        queries.push(format!("SELECT resource_id AS scope_id,CAST(entity_id AS SIGNED) AS owner FROM resource_members \
         WHERE resource_type='Team' AND resource_id IN ({}) AND entity_type='user' AND status='approved'",placeholders(personal.len())));
        args.extend(personal.iter().copied().map(StatementArg::Int));
    }
    if !groups.is_empty() {
        queries.push("SELECT g.scope_id,m.user_id AS owner FROM JSON_TABLE(?,'$[*]' COLUMNS(\
            scope_id BIGINT PATH '$[0]',group_name VARCHAR(255) PATH '$[1]')) AS g \
            JOIN namespace n ON n.name=g.group_name AND n.is_active=1 \
            JOIN resource_members m ON m.resource_type='Namespace' AND m.resource_id=n.id AND m.status='approved'".into());
        args.push(StatementArg::Str(encode(&groups)?));
    }
    let grants: Vec<Grant> = state
        .mysql
        .fetch_all(queries.join(" UNION ALL "), args)
        .await
        .map_err(db)?;
    let mut scopes = OwnerScopes::new();
    // The Team creator is always eligible, even without an explicit grant.
    scopes.insert(caller, BTreeMap::new());
    for grant in grants {
        if grant.owner != caller {
            scopes
                .entry(grant.owner)
                .or_default()
                .insert(grant.scope_id, true);
        }
    }
    Ok(scopes)
}

fn encode(value: impl serde::Serialize) -> Result<String, FastApiError> {
    serde_json::to_string(&value).map_err(|_| FastApiError::unhandled())
}

async fn running_count(
    state: &TeamsState,
    caller: i64,
    teams: &[Team],
) -> Result<i64, FastApiError> {
    let refs = References::collect(teams);
    let mut count = 0;
    if !refs.public.is_empty() {
        // Public groups have unrestricted owners. A single document lookup
        // avoids joining each active task against all referenced Teams.
        let sql = "SELECT COUNT(*) FROM tasks t WHERE t.kind='Task' AND t.is_active=1 \
            AND t.json->>'$.status.status' IN ('RUNNING','PENDING') \
            AND JSON_CONTAINS_PATH(CAST(? AS JSON),'one',CONCAT('$.',JSON_QUOTE(t.json->>'$.spec.teamRef.namespace'),'.',JSON_QUOTE(t.json->>'$.spec.teamRef.name')))";
        count = state
            .mysql
            .fetch_one(sql, (encode(&refs.public)?,))
            .await
            .map_err(db)?;
    }
    if refs.private.is_empty() {
        return Ok(count);
    }
    let scopes = candidate_owners(state, caller, &refs).await?;
    let owners: Vec<_> = scopes.keys().copied().collect();
    let tables = state.task_store.task_tables_for_owners(&owners);
    let teams = encode(&refs.private)?;
    for batch in tables.chunks(16) {
        let mut args = vec![StatementArg::Str(teams.clone()), StatementArg::Int(caller)];
        let mut queries = vec![];
        let mut sources = vec![TEAM_REFS.to_string()];
        for (index, (table, ids)) in batch.iter().enumerate() {
            let rows = ids.iter().map(|id| (id, &scopes[id])).collect::<Vec<_>>();
            args.push(StatementArg::Str(encode(rows)?));
            sources.push(format!(
                "eligible_{index} AS (SELECT * FROM JSON_TABLE(?,'$[*]' COLUMNS(\
                owner_id BIGINT PATH '$[0]',grants_json JSON PATH '$[1]')) AS owners)"
            ));
            queries.push(count_sql(table, index));
        }
        let sql = format!("{} {}", sources.join(", "), queries.join(" UNION ALL "));
        let counts: Vec<i64> = state.mysql.fetch_all(sql, args).await.map_err(db)?;
        count += counts.into_iter().sum::<i64>();
    }
    Ok(count)
}

const TEAM_REFS: &str = "WITH team_refs AS (SELECT DISTINCT BINARY members.team_name AS team_name,\
    BINARY members.team_ns AS team_ns,members.scope_id,actor.caller FROM JSON_TABLE(?,'$[*]' COLUMNS(\
    team_name VARCHAR(255) PATH '$[0]',team_ns VARCHAR(255) PATH '$[1]',scope_id BIGINT PATH '$[2]')) AS members \
    CROSS JOIN (SELECT ? AS caller) actor)";

fn count_sql(table: &str, index: usize) -> String {
    // Anchor task reads on the owner index, and exclude migrated base copies
    // even when the active state or status of the current copy has changed.
    let matches = "ON t.user_id=o.owner_id STRAIGHT_JOIN team_refs r ON BINARY t.json->>'$.spec.teamRef.name'=r.team_name \
        AND BINARY COALESCE(t.json->>'$.spec.teamRef.namespace','default')=r.team_ns \
        WHERE t.kind='Task' AND t.is_active=1 AND t.json->>'$.status.status' IN ('RUNNING','PENDING') \
        AND (o.owner_id=r.caller OR JSON_CONTAINS_PATH(o.grants_json,'one',CONCAT('$.',JSON_QUOTE(CAST(r.scope_id AS CHAR))))) \
        AND (r.team_ns!='default' OR COALESCE(CAST(NULLIF(t.json->>'$.spec.teamRef.user_id','null') AS SIGNED),t.user_id)=r.caller)";
    let mut query =
        format!("SELECT COUNT(*) FROM eligible_{index} o STRAIGHT_JOIN `{table}` t {matches}");
    if table != "tasks" {
        query.push_str(&format!(
            " UNION ALL SELECT COUNT(*) FROM eligible_{index} o STRAIGHT_JOIN tasks t {matches} \
            AND NOT EXISTS(SELECT 1 FROM `{table}` s WHERE s.id=t.id)"
        ));
    }
    query
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bot_delete_is_registered() {
        assert!(crate::registered_routes().contains(&("/api/bots/:bot_id", 1)));
    }

    #[test]
    fn teams_share_namespace_grants_but_not_personal_grants() {
        let team = |id, namespace: &str| Team {
            id,
            name: id.to_string(),
            namespace: namespace.to_string(),
            is_public: 0,
        };
        let teams = [
            team(1, "a/b"),
            team(2, "a/b"),
            team(3, "default"),
            team(4, "default"),
        ];
        let refs = References::collect(&teams);
        assert_eq!(refs.groups.len(), 1);
        assert_eq!(
            refs.private.iter().map(|row| row.2).collect::<Vec<_>>(),
            [1, 1, 3, 4]
        );
    }
}
