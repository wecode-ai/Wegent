// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Read each referenced Team and its two possible grants once per dispatch.
//! Never share these reads across requests or with the final locked check.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result, ensure};
use brz_mysql::{FromMysqlRow, Json, MysqlExecutor, MysqlRow};
use serde_json::Value;

use super::{
    Grant, KIND_COLUMNS, KindRow, LIVE, Node, SUPPORTED_TEAM, approved, legacy_owner_matches,
    legacy_team_binding,
};

const REVOKED: &str = "Agent resource authorization is revoked or unavailable";

struct Definition {
    team: KindRow,
    workspace: Option<Grant>,
    project: Option<Grant>,
}

pub(crate) async fn authorized_teams(
    mysql: &mut impl MysqlExecutor,
    project: &str,
    workspace: i64,
    bindings: BTreeMap<i64, Vec<&Node>>,
) -> Result<BTreeMap<i64, KindRow>> {
    if bindings.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut definitions = definitions(mysql, project, workspace, bindings.keys().copied()).await?;
    let mut teams = BTreeMap::new();
    let mut legacy = BTreeSet::new();
    for (id, agents) in bindings {
        let definition = definitions.remove(&id).context(REVOKED)?;
        for agent in agents {
            if agent.metadata.0["authorization_version"] == 3 {
                ensure!(definition.project.as_ref().is_some_and(approved), REVOKED);
            } else if let Some(grant) = &definition.workspace {
                ensure!(approved(grant), REVOKED);
            } else if !legacy_team_binding(agent, definition.team.user_id) {
                legacy.insert(id);
            }
        }
        teams.insert(id, definition.team);
    }
    if !legacy.is_empty() {
        check_legacy_owners(mysql, project, &teams, legacy).await?;
    }
    Ok(teams)
}

async fn definitions(
    mysql: &mut impl MysqlExecutor,
    project: &str,
    workspace: i64,
    ids: impl ExactSizeIterator<Item = i64>,
) -> Result<BTreeMap<i64, Definition>> {
    let placeholders = vec!["?"; ids.len()].join(",");
    let params = [
        workspace.to_string(),
        project.to_owned(),
        project.to_owned(),
    ]
    .into_iter()
    .chain(ids.map(|id| id.to_string()))
    .collect::<Vec<_>>();
    // The grant key is unique. Keep the byte-exact v3 project checks from
    // PROJECT_TEAM_GRANT even on case-insensitive installations.
    let rows: Vec<MysqlRow> = mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS}, w.role AS w_role, w.status AS w_status,
                p.role AS p_role, p.status AS p_status
         FROM kinds
         LEFT JOIN resource_members w ON w.resource_type='Team' AND w.resource_id=kinds.id
              AND w.entity_type='workspace' AND w.entity_id=?
         LEFT JOIN resource_members p ON p.resource_type='Team' AND p.resource_id=kinds.id
              AND p.entity_type='project' AND p.entity_id=?
              AND CAST(p.resource_type AS BINARY)='Team' AND CAST(p.entity_type AS BINARY)='project'
              AND CAST(p.entity_id AS BINARY)=?
         WHERE kinds.id IN ({placeholders}) AND kinds.kind='Team' AND kinds.is_active
              AND {SUPPORTED_TEAM}"
            ),
            params,
        )
        .await?;
    let mut definitions = BTreeMap::new();
    for row in rows {
        let workspace = grant(&row, "w_status", "w_role")?;
        let project = grant(&row, "p_status", "p_role")?;
        let team = KindRow::from_mysql_row(row)?;
        definitions.insert(
            team.id,
            Definition {
                team,
                workspace,
                project,
            },
        );
    }
    Ok(definitions)
}

fn grant(row: &MysqlRow, status: &str, role: &str) -> Result<Option<Grant>> {
    Ok(match row.get(status)? {
        Some(status) => Some(Grant {
            status,
            role: row.get_required(role)?,
        }),
        None => None,
    })
}

// A different, older binding in this project may prove the owner's grant.
// Only ungranted pre-v3 Teams need this lookup, never a revoked Team.
async fn check_legacy_owners(
    mysql: &mut impl MysqlExecutor,
    project: &str,
    teams: &BTreeMap<i64, KindRow>,
    mut pending: BTreeSet<i64>,
) -> Result<()> {
    let placeholders = vec!["?"; pending.len()].join(",");
    let params = std::iter::once(project.to_owned())
        .chain(pending.iter().map(i64::to_string))
        .collect::<Vec<_>>();
    let team = "CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS SIGNED)";
    let rows: Vec<(i64, i64, Json<Value>)> = mysql.fetch_all(format!(
        "SELECT {team}, COALESCE(created_by_user_id,0), JSON_OBJECT('version',metadata->'$.authorization_version')
         FROM loop_items WHERE resource_type='chat_agent' AND cloud_project_id=?
         AND status='active' AND {LIVE} AND {team} IN ({placeholders})"), params).await?;
    for (id, creator, authorization) in rows {
        let owner = teams.get(&id).context(REVOKED)?.user_id;
        if legacy_owner_matches(&authorization.0["version"], creator, owner) {
            pending.remove(&id);
        }
    }
    ensure!(pending.is_empty(), REVOKED);
    Ok(())
}
