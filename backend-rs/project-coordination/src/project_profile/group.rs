// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! One preparation pass for a legacy collaboration dispatch. The writer
//! rechecks execution authority before it commits the claim.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result, ensure};
use brz_mysql::{FromMysqlRow, MysqlExecutor, MysqlRow, MysqlService};
use serde_json::Value;
use wegent_resource_store::kind_rows::KindRow;

use super::{Admission, authority, environment_config, materialize, store};
use crate::cloud_projects::members::MembershipRow;
use crate::project_group_access::{group_agent_statement, member_id};
use crate::project_store::{COLUMNS, Node};

pub(crate) type Members = BTreeMap<String, (Node, BTreeSet<String>)>;

/// An exact Agent and its already-authorized Team for one preparation pass.
pub struct GroupMember<'a> {
    agent: &'a Node,
    aliases: &'a BTreeSet<String>,
    team: Option<&'a KindRow>,
    assigner: i64,
}

impl GroupMember<'_> {
    pub fn agent(&self) -> &Node {
        self.agent
    }
    pub fn aliases(&self) -> &BTreeSet<String> {
        self.aliases
    }
    pub fn team(&self) -> Option<&KindRow> {
        self.team
    }
    pub fn assigner(&self) -> i64 {
        self.assigner
    }
}

fn team_id(agent: &Node) -> Option<i64> {
    authority::integer(&agent.metadata.0["wegent_team_id"]).filter(|id| *id != 0)
}

pub struct GroupProfiles<'a> {
    mysql: &'a MysqlService,
    issue: &'a Node,
    assigner: i64,
    project: Node,
    environment: Value,
    members: Members,
    teams: BTreeMap<i64, KindRow>,
}

impl<'a> GroupProfiles<'a> {
    pub async fn prepare(
        mut mysql: &'a MysqlService,
        issue: &'a Node,
        group: &Value,
        assigner: i64,
    ) -> Result<Self> {
        let project = store::get(mysql, "project", &issue.cloud_project_id)
            .await?
            .context("Wework execution project is unavailable")?;
        let workspace = authority::parent(mysql, &project.id).await?;
        let ids = std::iter::once(&group["leader"])
            .chain(group["members"].as_array().into_iter().flatten())
            .filter(|member| member["kind"] == "agent")
            .map(member_id)
            .collect::<BTreeSet<_>>();
        let (members, teams) =
            authorized_members_on(&mut mysql, &project.id, workspace, ids, assigner).await?;
        let environment = environment_config(mysql, &project, workspace).await?;
        Ok(Self {
            mysql,
            issue,
            assigner,
            project,
            environment,
            members,
            teams,
        })
    }

    pub fn members(&self) -> impl ExactSizeIterator<Item = GroupMember<'_>> {
        self.members.values().map(|(agent, aliases)| GroupMember {
            agent,
            aliases,
            assigner: self.assigner,
            team: team_id(agent).and_then(|id| self.teams.get(&id)),
        })
    }

    pub async fn build(&self, execution_id: i64, input: &Admission) -> Result<Value> {
        ensure!(
            self.assigner == input.assigner,
            "Collaboration assigner changed"
        );
        let (agent, _) = self
            .members
            .get(&input.agent_id)
            .context("Collaboration Agent is unavailable")?;
        materialize(
            self.mysql,
            self.issue,
            &self.project,
            &self.environment,
            Some(agent),
            execution_id,
            input,
        )
        .await
    }
}

/// Resolve a distinct set of participants against one live authorization view.
pub(crate) async fn authorized_members_on(
    mysql: &mut impl MysqlExecutor,
    project: &str,
    workspace: i64,
    ids: BTreeSet<String>,
    assigner: i64,
) -> Result<(Members, BTreeMap<i64, KindRow>)> {
    let members = resolve(mysql, project, ids).await?;
    let mut native = BTreeMap::new();
    let mut bindings = BTreeMap::<i64, Vec<&Node>>::new();
    for (agent, _) in members.values() {
        authority::require_visibility(agent, assigner)?;
        if let Some(team) = team_id(agent) {
            bindings.entry(team).or_default().push(agent);
        } else {
            native.insert(agent.id.as_str(), &agent.metadata.0);
        }
    }
    check_grants(mysql, workspace, native).await?;
    let teams = authority::authorized_teams(mysql, project, workspace, bindings).await?;
    Ok((members, teams))
}

async fn resolve(
    mysql: &mut impl MysqlExecutor,
    project: &str,
    mut ids: BTreeSet<String>,
) -> Result<Members> {
    ensure!(
        !ids.contains(""),
        "Collaboration Agent identity is unavailable"
    );
    let mut members = Members::new();
    // Exact Agent IDs take precedence. Old Team IDs resolve to the first
    // active binding by Agent ID, just as in resolve_agent_on.
    for by_team in [false, true] {
        if ids.is_empty() {
            break;
        }
        let (sql, params) = group_agent_statement(project, &ids, by_team, COLUMNS);
        let rows: Vec<MysqlRow> = mysql.fetch_all(sql, params).await?;
        for row in rows {
            let alias: String = row.get_required("member_key")?;
            if ids.remove(&alias) {
                let id: String = row.get_required("id")?;
                let member = match members.entry(id.clone()) {
                    std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::btree_map::Entry::Vacant(entry) => {
                        entry.insert((Node::from_mysql_row(row)?, BTreeSet::from([id])))
                    }
                };
                member.1.insert(alias);
            }
        }
    }
    ensure!(
        ids.is_empty(),
        "Collaboration group member Agent is unavailable"
    );
    Ok(members)
}

async fn check_grants(
    mysql: &mut impl MysqlExecutor,
    workspace: i64,
    mut native: BTreeMap<&str, &Value>,
) -> Result<()> {
    if native.is_empty() {
        return Ok(());
    }
    let placeholders = vec!["?"; native.len()].join(",");
    let params = std::iter::once(workspace.to_string())
        .chain(native.keys().map(|id| (*id).to_owned()))
        .collect::<Vec<_>>();
    let rows: Vec<(String, String, String)> = mysql
        .fetch_all(
            format!(
                "SELECT entity_id, role, status FROM resource_members
         WHERE resource_type='Workspace' AND resource_id=CAST(? AS SIGNED)
           AND entity_type='project_agent' AND entity_id IN ({placeholders})"
            ),
            params,
        )
        .await?;
    for (id, role, status) in rows {
        let metadata = native
            .remove(id.as_str())
            .context("Ambiguous Agent authorization")?;
        authority::require_agent_grant(metadata, Some(&MembershipRow { role, status }))?;
    }
    for metadata in native.into_values() {
        authority::require_agent_grant(metadata, None)?;
    }
    Ok(())
}
