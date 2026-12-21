// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The native project editor stores role assignments as collaboration groups.
//! Bind project-agent IDs at this boundary, including legacy Team references.

use super::*;
use crate::protocol::collaboration::group_agent_ids;
use crate::task_runtime::LoopItem;

mod issue;

pub struct Assignments {
    pub(super) rows: Vec<Value>,
    pub(super) by_id: HashMap<String, usize>,
    by_agent: HashMap<String, Vec<usize>>,
    leaders: HashMap<String, String>,
    pub(super) agents: HashMap<String, Value>,
    aliases: HashMap<String, String>,
    by_team: HashMap<String, Option<String>>,
    missing_bindings: HashSet<String>,
}

impl Assignments {
    pub fn local(runtime: &TaskRuntime, project: &mut LoopItem) -> Result<Self, String> {
        let rows = match project.metadata.get_mut("collaboration_groups") {
            None | Some(Value::Null) => vec![],
            Some(Value::Array(items)) => std::mem::take(items),
            _ => return Err("Invalid project agent assignments".into()),
        };
        let needed: HashSet<_> = rows
            .iter()
            .flat_map(group_agent_ids)
            .filter(|key| key.parse::<u64>().is_ok())
            .collect();
        let aliases = runtime
            .stand_in_store()
            .project_agent_aliases(&project.id, &needed)
            .map_err(|error| error.to_string())?;
        Self::new(rows, HashMap::new(), Some(aliases))
    }

    pub async fn backend(context: &BackendToolContext<'_>) -> Result<Self, String> {
        Self::catalog(context, &Value::Null).await
    }

    /// Direct automation targets need caller access, independent of any roles.
    pub async fn require_agent(
        context: &BackendToolContext<'_>,
        target: &str,
    ) -> Result<(), String> {
        let agents = cloud_agents(context, &Value::Null).await?;
        if agents
            .iter()
            .any(|agent| agent["id"] == target && Self::active_name(agent).is_some())
        {
            return Ok(());
        }
        Err("The target agent is unavailable in this project".into())
    }

    pub(super) async fn catalog(
        context: &BackendToolContext<'_>,
        args: &Value,
    ) -> Result<Self, String> {
        let (agents, mut groups) = tokio::try_join!(
            cloud_agents(context, args),
            project_config::request(context, Method::GET, &["collaboration-groups"], None)
        )?;
        let mut by_id = HashMap::with_capacity(agents.len());
        for agent in agents {
            by_id.insert(id(&agent, "id")?.to_owned(), agent);
        }
        let Some(Value::Array(rows)) = groups.get_mut("items").map(Value::take) else {
            return Err("Unexpected project agent assignments".into());
        };
        Self::new(rows, by_id, None)
    }

    fn new(
        rows: Vec<Value>,
        agents: HashMap<String, Value>,
        local_aliases: Option<HashMap<String, String>>,
    ) -> Result<Self, String> {
        let local = local_aliases.is_some();
        let mut data = Self {
            rows,
            agents,
            aliases: local_aliases.unwrap_or_default(),
            by_id: HashMap::new(),
            by_agent: HashMap::new(),
            leaders: HashMap::new(),
            by_team: HashMap::new(),
            missing_bindings: HashSet::new(),
        };
        for (key, agent) in &data.agents {
            if let Some(team) = agent["wegent_team_id"].as_i64() {
                data.by_team
                    .entry(team.to_string())
                    .and_modify(|item| *item = None)
                    .or_insert_with(|| Some(key.clone()));
            }
        }
        for (index, row) in data.rows.iter().enumerate() {
            let key = id(row, "id")?;
            if data.by_id.insert(key.to_owned(), index).is_some() {
                return Err("Duplicate project assignment IDs".into());
            }
            if local
                && group_agent_ids(row)
                    .any(|key| key.parse::<u64>().is_ok() && !data.aliases.contains_key(key))
            {
                data.missing_bindings.insert(key.to_owned());
            }
            let leader = &row["leader"];
            let raw = id(leader, "id")?;
            if leader["kind"] != "agent" {
                continue;
            }
            let resolved = data.bound_agent(row, raw)?.to_owned();
            data.by_agent
                .entry(resolved.clone())
                .or_default()
                .push(index);
            data.leaders.insert(key.to_owned(), resolved);
        }
        Ok(data)
    }

    fn bound_agent<'a>(&'a self, row: &Value, raw: &'a str) -> Result<&'a str, String> {
        if row["owner_type"] == "project" && self.agents.contains_key(raw) {
            return Ok(raw);
        }
        match self.by_team.get(raw) {
            Some(Some(binding)) => Ok(binding.as_str()),
            Some(None) => Err("An agent has multiple project bindings".into()),
            None => Ok(self.canonical(raw)),
        }
    }

    pub fn agent_name(&self, key: &str) -> Option<&str> {
        Self::active_name(self.agents.get(key)?)
    }

    fn active_name(agent: &Value) -> Option<&str> {
        if agent["can_use"] != true || agent["status"] != "active" {
            return None;
        }
        agent["name"].as_str()
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.rows.get(*self.by_id.get(key)?)
    }

    pub(in super::super) fn assignment_names(&self) -> impl Iterator<Item = &str> {
        self.rows.iter().filter_map(|row| row["name"].as_str())
    }

    pub(in super::super) fn agents(&self) -> impl Iterator<Item = &Value> {
        self.agents.values()
    }

    pub(in super::super) fn agent_has_roles(&self, agent: &str) -> bool {
        self.by_agent.contains_key(agent)
    }

    pub(super) fn canonical<'a>(&'a self, key: &'a str) -> &'a str {
        self.aliases.get(key).map_or(key, String::as_str)
    }

    pub(super) fn missing_binding(&self, key: &str) -> bool {
        self.missing_bindings.contains(key)
    }

    pub fn leader(&self, key: &str) -> Option<(&str, &str)> {
        if self.missing_binding(key) {
            return None;
        }
        let leader = &self.get(key)?["leader"];
        match leader["kind"].as_str()? {
            "agent" => Some(("agent", self.leaders.get(key)?.as_str())),
            "human" => Some(("human", leader["id"].as_str()?)),
            _ => None,
        }
    }

    pub(super) fn for_agent(&self, agent: &str) -> impl Iterator<Item = &Value> {
        self.by_agent
            .get(agent)
            .into_iter()
            .flatten()
            .map(move |index| &self.rows[*index])
    }

    /// Call only after collaboration was selected. Issue delegation and role
    /// editing can infer a single assignment. Automation rules supply its ID.
    pub fn resolve(
        &self,
        kind: &str,
        target: &str,
        assignment: Option<&str>,
    ) -> Result<Option<&str>, String> {
        if kind == "agent" && self.agents.contains_key(target) && self.agent_name(target).is_none()
        {
            return Err("The target agent is unavailable in this project".into());
        }
        let row = if let Some(key) = assignment {
            if self.missing_binding(key) {
                return Err("Restore the assignment’s missing project agent binding first".into());
            }
            if self.leader(key) != Some((kind, target)) {
                return Err("assignment_id does not belong to this leader".into());
            }
            self.get(key).ok_or("Unknown project assignment")?
        } else if kind == "agent" {
            let mut matches = self.for_agent(target);
            let Some(row) = matches.next() else {
                return Ok(None);
            };
            if matches.next().is_some() {
                return Err("Several assignments use this agent. Specify assignment_id from list_project_agents.".into());
            }
            row
        } else {
            return Ok(None);
        };
        if row["binding_required"] == true || self.missing_binding(id(row, "id")?) {
            return Err("The assignment requires new project agent bindings".into());
        }
        Ok(Some(id(row, "id")?))
    }
}
