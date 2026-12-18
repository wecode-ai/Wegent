// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

const DISPLAY_NAME: &str =
    "COALESCE(NULLIF(json_extract(a.metadata, '$.display_name'), ''), a.title, a.name, 'AI')";

const ACTIVE_AGENTS: &str = "
    FROM json_each(?1) wanted CROSS JOIN loop_items a ON a.id=wanted.value
    WHERE a.resource_type='chat_agent' AND a.deleted_at IS NULL AND a.status='active'
      AND (a.cloud_project_id=?2 OR (
          a.cloud_project_id=?3 AND EXISTS (
              SELECT 1 FROM loop_items b
              WHERE b.id='project-team:' || json_array(?2,a.id)
                AND b.resource_type='project_team_binding'
                AND b.status='active' AND b.deleted_at IS NULL
          )
      ))";

fn keys(ids: &[&str]) -> Result<String, TaskRuntimeError> {
    serde_json::to_string(ids).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
}

impl LocalTaskStore {
    /// Historic project roles may address a numeric Team ID. Restrict the
    /// mapping to active agents owned by or explicitly bound to this project.
    pub fn project_agent_aliases(
        &self,
        project_id: &str,
        aliases: &HashSet<&str>,
    ) -> Result<HashMap<String, String>, TaskRuntimeError> {
        if aliases.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.connection()?;
        read_agents(
            &connection,
            project_id,
            &aliases.iter().copied().collect::<Vec<_>>(),
            aliases,
            "a.id",
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }

    /// Read only the named active agents, including explicitly bound workspace
    /// agents. Do not materialize prompts, credentials or the full catalog.
    pub fn project_agent_names(
        &self,
        project_id: &str,
        ids: &[&str],
    ) -> Result<HashMap<String, String>, TaskRuntimeError> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.connection()?;
        read_agents(
            &connection,
            project_id,
            ids,
            &HashSet::new(),
            DISPLAY_NAME,
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }
}

const ROUTING: &str = "json_extract(a.metadata, '$.execution_policy', '$.model_policy', '$.routing_configuration_required')";

fn routing(row: &Row<'_>) -> rusqlite::Result<(String, Value)> {
    let raw: String = row.get(1)?;
    let [execution, model, required]: [Value; 3] = serde_json::from_str(&raw).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok((
        row.get(0)?,
        json!({"execution_policy":execution,"model_policy":model,"routing_configuration_required":required}),
    ))
}

pub(super) fn automation_policies(
    connection: &Connection,
    project_id: &str,
    ids: &[&str],
    role_ids: &HashSet<&str>,
) -> Result<HashMap<String, Value>, TaskRuntimeError> {
    read_agents(connection, project_id, ids, role_ids, ROUTING, routing)
}

fn read_agents<T>(
    connection: &Connection,
    project_id: &str,
    ids: &[&str],
    role_ids: &HashSet<&str>,
    projection: &'static str,
    mut read: impl FnMut(&Row<'_>) -> rusqlite::Result<(String, T)>,
) -> Result<HashMap<String, T>, TaskRuntimeError> {
    let mut statement =
        connection.prepare(&format!("SELECT a.id, {projection} {ACTIVE_AGENTS}"))?;
    let mut records: HashMap<String, T> = statement
        .query_map(
            params![keys(ids)?, project_id, DEFAULT_WORK_ITEM_PROJECT_ID],
            &mut read,
        )?
        .collect::<Result<_, _>>()?;

    // Older role definitions can hold a numeric Wegent Team ID. Resolve only
    // missing aliases in one project-scoped batch, never for direct targets.
    let aliases: Vec<_> = role_ids
        .iter()
        .copied()
        .filter(|id| !records.contains_key(*id) && id.parse::<u64>().is_ok())
        .collect();
    if !aliases.is_empty() {
        records.extend(read_aliases(
            connection, project_id, &aliases, projection, read,
        )?);
    }
    Ok(records)
}

fn read_aliases<T>(
    connection: &Connection,
    project_id: &str,
    aliases: &[&str],
    projection: &'static str,
    read: impl FnMut(&Row<'_>) -> rusqlite::Result<(String, T)>,
) -> Result<HashMap<String, T>, TaskRuntimeError> {
    let mut records = HashMap::new();
    let mut statement = connection.prepare(&format!(
        "WITH members AS (
                SELECT id FROM loop_items INDEXED BY idx_loop_items_project_type
                 WHERE cloud_project_id=?2 AND resource_type='chat_agent'
                UNION ALL
                SELECT parent_id FROM loop_items INDEXED BY idx_loop_items_project_type
                 WHERE cloud_project_id=?2 AND resource_type='project_team_binding'
                   AND status='active' AND deleted_at IS NULL
             )
             SELECT CAST(json_extract(a.metadata,'$.wegent_team_id') AS TEXT), {projection}
             FROM members m CROSS JOIN loop_items a ON a.id=m.id
             WHERE a.resource_type='chat_agent' AND a.deleted_at IS NULL AND a.status='active'
               AND a.cloud_project_id IN (?2,?3)
               AND CAST(json_extract(a.metadata,'$.wegent_team_id') AS TEXT)
                   IN (SELECT value FROM json_each(?1))"
    ))?;
    let rows = statement.query_map(
        params![keys(aliases)?, project_id, DEFAULT_WORK_ITEM_PROJECT_ID],
        read,
    )?;
    for row in rows {
        let (alias, entry) = row?;
        if records.insert(alias, entry).is_some() {
            return Err(TaskRuntimeError::Invalid(
                "Ambiguous automation agent binding".into(),
            ));
        }
    }
    Ok(records)
}
