// SPDX-License-Identifier: Apache-2.0
//! Personal Agent market. Workspace visibility alone does not confer delegation.
use super::service::internal;
use crate::{ResourceReadinessState, http_compat::FastApiError, sql_support::quote_sql_literal};
use brz_mysql::{MysqlResult, MysqlRow};
use serde_json::{Value, json};
use std::collections::HashMap;
use wegent_python_compat::py_str_set_order::{PyStrSetOrder, TupleField, tuple_set_order};

type Key = (i64, String, String);
#[derive(Default)]
struct Access {
    workspaces: Vec<String>,
    delegated: bool,
    maintain: bool,
    device: bool,
    model: bool,
}

fn leader(owner: i64, members: &Value) -> Option<Key> {
    let list = members.as_array()?;
    let member = list
        .iter()
        .find(|m| m["role"] == "leader")
        .or_else(|| list.first())?;
    let bot = &member["botRef"];
    let ns = match bot.get("namespace") {
        Some(v) => v.as_str()?,
        None => "default",
    };
    Some((owner, ns.into(), bot["name"].as_str()?.into()))
}

// Only project connector identifiers, never the server definitions or credentials.
fn connector_slugs(value: Option<Value>) -> Vec<String> {
    let Some(Value::Array(entries)) = value else {
        return Vec::new();
    };
    let mut slugs = entries
        .into_iter()
        .filter_map(|v| match v {
            Value::String(s)
                if !s.is_empty()
                    && s.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-')
                    }) =>
            {
                Some(s)
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    slugs.sort_unstable();
    slugs.dedup();
    slugs
}

fn routing_sql(keys: Vec<Key>) -> String {
    let keys = tuple_set_order(keys, |(owner, ns, name)| {
        [
            TupleField::Int(*owner),
            TupleField::Str(ns),
            TupleField::Str(name),
        ]
    });
    let names = PyStrSetOrder::from_values(keys.iter().map(|x| x.2.clone()))
        .order()
        .iter()
        .map(|s| quote_sql_literal(s))
        .collect::<Vec<_>>()
        .join(", ");
    let tuples = keys
        .iter()
        .map(|(owner, ns, name)| {
            format!(
                "({}, {}, {owner})",
                quote_sql_literal(name),
                quote_sql_literal(ns)
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "{} AND kinds.name IN ({names}) AND (kinds.name, kinds.namespace, CAST(kinds.user_id AS SIGNED INTEGER)) IN ({tuples})",
        include_str!("market/bots.sql").trim_end()
    )
}

pub(super) async fn list(
    state: &ResourceReadinessState,
    user: i64,
    activity: bool,
) -> Result<Value, FastApiError> {
    read(state, user, activity).await.map_err(internal)
}

async fn read(state: &ResourceReadinessState, user: i64, activity: bool) -> MysqlResult<Value> {
    let db = &state.mysql;
    let sql = format!(include_str!("market/grants.sql"), user = user);
    let grants: Vec<MysqlRow> = db.fetch_all(sql.trim_end(), ()).await?;
    let mut access = HashMap::<i64, Access>::new();
    let mut bindings = Vec::new();
    let mut delegated = Vec::new();
    for row in grants {
        let id = row.get_at(0)?;
        let a = access.entry(id).or_default();
        if let Some(ws) = row.get_at::<Option<String>>(1)? {
            if a.workspaces.is_empty() {
                bindings.push(id);
            }
            a.workspaces.push(ws);
        } else {
            if !a.delegated {
                delegated.push(id);
            }
            a.delegated = true;
            a.maintain |= row.get_at::<Option<String>>(2)?.as_deref() == Some("Maintainer");
            a.device |= row.get_at::<Option<i64>>(3)?.unwrap_or_default() != 0;
            a.model |= row.get_at::<Option<i64>>(4)?.unwrap_or_default() != 0;
        }
    }
    // Only delegated recipients need the internal leader reference. Workspace
    // visibility alone must not trigger a Bot or Ghost lookup.
    let delegated_filter = if delegated.is_empty() {
        String::new()
    } else {
        let ids = delegated
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        format!(" OR kinds.id IN ({ids})")
    };
    // Python: grants.keys() | roles.keys()
    let ids = bindings
        .into_iter()
        .chain(delegated)
        .collect::<brz_collections::BrzHashSet<i64>>();
    let shared = if ids.is_empty() {
        String::new()
    } else {
        let ids = ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        format!(" UNION ALL SELECT kinds.id \nFROM kinds \nWHERE kinds.id IN ({ids})")
    };
    let sql = format!(
        include_str!("market/teams.sql"),
        user = user,
        delegated = delegated_filter,
        shared = shared
    );
    let teams: Vec<MysqlRow> = db.fetch_all(sql.trim_end(), ()).await?;
    let mut leaders = Vec::new();
    for row in &teams {
        let members = row.get_at::<Option<Value>>(5)?.unwrap_or_default();
        leaders.push(leader(row.get_at(1)?, &members));
    }
    let keys = leaders.iter().flatten().cloned().collect::<Vec<_>>();
    let mut routing = HashMap::<Key, (bool, bool, String, Vec<String>)>::new();
    if !keys.is_empty() {
        let rows: Vec<MysqlRow> = db.fetch_all(&routing_sql(keys), ()).await?;
        for row in rows {
            routing.insert(
                (row.get_at(0)?, row.get_at(1)?, row.get_at(2)?),
                (
                    text(&row, 3)?.as_deref() == Some("fixed"),
                    text(&row, 4)?.as_deref() == Some("fixed"),
                    text(&row, 5)?.unwrap_or_default(),
                    connector_slugs(row.get_at(6)?),
                ),
            );
        }
    }
    let counts = if activity && !teams.is_empty() {
        Some(state.activity.snapshot(db).await?)
    } else {
        None
    };
    let mut agents = Vec::new();
    for (row, key) in teams.into_iter().zip(leaders) {
        let id = row.get_at::<i64>(0)?;
        let owner = row.get_at::<i64>(1)?;
        let own = user == owner;
        let (device, model, shell, connectors) = key
            .and_then(|k| routing.get(&k))
            .cloned()
            .unwrap_or_default();
        let a = access.remove(&id).unwrap_or_default();
        let display = row
            .get_at::<Option<Value>>(4)?
            .and_then(|s| s.as_str().map(str::to_owned))
            .filter(|s| !s.trim().is_empty());
        let name = display.unwrap_or(row.get_at(2)?);
        let mut agent = json!({
            "id": id.to_string(),
            "team_id": id,
            "runtime": own.then_some(shell),
            "name": name,
            "owner_id": owner.to_string(),
            "owner_type": "user",
            "owner_name": text(&row, 3)?.unwrap_or_default(),
            "status": "unchecked",
            "shared": !own,
            "can_delegate": a.delegated,
            "can_maintain": a.maintain,
            "workspace_ids": a.workspaces,
            "capability_description": text(&row, 7)?,
            "category": text(&row, 8)?,
            "example": text(&row, 6)?,
            "has_fixed_device": if own {device} else {a.device},
            "has_fixed_model": if own {model} else {a.model}
        });
        if !own && a.delegated && !connectors.is_empty() {
            agent["connector_slugs"] = json!(connectors);
        }
        if let Some(counts) = &counts {
            agent["completed_tasks_30d"] = json!(counts.get(&id).copied().unwrap_or_default());
        }
        agents.push(agent);
    }
    Ok(json!({"agents":agents,"execution_environments":[]}))
}

#[test]
fn leader_precedes_first_member_and_falls_back_for_solo_team() {
    let members = json!([{"botRef":{"name":"first"}},{"role":"leader","botRef":{"name":"second","namespace":"team"}}]);
    assert_eq!(
        leader(1, &members),
        Some((1, "team".into(), "second".into()))
    );
    assert_eq!(
        leader(1, &json!([members[0]])),
        Some((1, "default".into(), "first".into()))
    );
    assert_eq!(leader(1, &Value::Null), None);
}

// MySQL reports JSON_UNQUOTE expressions as BLOB on some servers.
#[derive(serde::Serialize)]
#[serde(transparent)]
pub(super) struct CatalogText(String);

impl brz_mysql::FromMysqlCol for CatalogText {
    fn from_mysql_col(row: &MysqlRow, index: usize) -> MysqlResult<Self> {
        match row.get_at::<String>(index) {
            Ok(s) => Ok(Self(s)),
            Err(original) => String::from_utf8(row.get_at::<Vec<u8>>(index)?)
                .map(Self)
                .map_err(|_| original),
        }
    }
}
fn text(row: &MysqlRow, index: usize) -> MysqlResult<Option<String>> {
    Ok(row.get_at::<Option<CatalogText>>(index)?.map(|v| v.0))
}
#[cfg(test)]
impl From<&str> for CatalogText {
    fn from(s: &str) -> Self {
        Self(s.to_owned())
    }
}

type Counts = std::sync::Arc<HashMap<i64, i64>>;

/// Cache only aggregate counts. Catalog visibility is checked on every request.
#[derive(Default)]
pub struct MarketActivity {
    cached: tokio::sync::RwLock<Option<(std::time::Instant, Counts)>>,
    refresh: tokio::sync::Mutex<()>,
}

impl MarketActivity {
    async fn snapshot(&self, db: &brz_mysql::MysqlService) -> MysqlResult<Counts> {
        use std::time::{Duration, Instant};
        let _guard = match self.refresh.try_lock() {
            Ok(guard) => guard,
            Err(_) => {
                if let Some((_, counts)) = &*self.cached.read().await {
                    return Ok(counts.clone());
                }
                self.refresh.lock().await
            }
        };
        if let Some((expires, counts)) = &*self.cached.read().await
            && *expires > Instant::now()
        {
            return Ok(counts.clone());
        }
        let now = chrono::Utc::now().naive_utc();
        let rows: Vec<(Option<i64>, i64)> = db.fetch_all(
            r"SELECT CASE WHEN team_id = 0 THEN CAST(COALESCE(
                JSON_UNQUOTE(JSON_EXTRACT(payload, '$.runtime_selection.team_ref')),
                JSON_UNQUOTE(JSON_EXTRACT(payload, '$.team_ref'))) AS SIGNED)
                ELSE team_id END AS activity_team, COUNT(DISTINCT loop_item_id)
            FROM (SELECT team_id, loop_item_id,
                    IF(JSON_VALID(execution_payload), execution_payload, JSON_OBJECT()) AS payload
                  FROM loop_item_executions
                  WHERE status = 'completed' AND completed_at BETWEEN ? AND ? AND loop_item_id <> '') AS recent
            GROUP BY activity_team",
            (now - chrono::Duration::days(30), now)
        ).await?;
        let counts: Counts = std::sync::Arc::new(
            rows.into_iter()
                .filter_map(|(id, count)| id.filter(|v| *v > 0).map(|v| (v, count)))
                .collect(),
        );
        *self.cached.write().await =
            Some((Instant::now() + Duration::from_secs(3600), counts.clone()));
        Ok(counts)
    }
}
