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

// A connection keeps just its last requested project. The same projection
// answers both Unicode name conflicts and legacy Team IDs. Never cache
// prompts, policies, or the authorization of an explicit agent selection.
pub(super) struct Directory {
    project: String,
    data_version: Option<i64>,
    names: HashMap<String, Vec<String>>,
    aliases: HashMap<String, Option<String>>,
}

impl Directory {
    fn load(
        connection: &Connection,
        project: &str,
        data_version: i64,
    ) -> Result<Self, TaskRuntimeError> {
        let mut data = Self {
            project: project.to_owned(),
            data_version: Some(data_version),
            names: HashMap::new(),
            aliases: HashMap::new(),
        };
        let mut statement = connection.prepare_cached(&format!(
            "SELECT a.id, {DISPLAY_NAME}, {ALIAS} {ACTIVE_MEMBERS}"
        ))?;
        let mut rows = statement.query(params![project, DEFAULT_WORK_ITEM_PROJECT_ID])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let name = row.get::<_, String>(1)?.trim().to_lowercase();
            if let Some(alias) = row
                .get::<_, Option<String>>(2)?
                .filter(|alias| alias.parse::<u64>().is_ok())
            {
                data.aliases
                    .entry(alias)
                    .and_modify(|binding| *binding = None)
                    .or_insert_with(|| Some(id.clone()));
            }
            data.names.entry(name).or_default().push(id);
        }
        Ok(data)
    }
}

impl LocalTaskStore {
    // Call after a successful member write, before releasing the connection.
    // A workspace agent may also appear in the cached project's bindings.
    pub(super) fn invalidate_agent_directory(&self, project: &str) -> Result<(), TaskRuntimeError> {
        let mut cache = self
            .agent_directory
            .lock()
            .map_err(|_| TaskRuntimeError::LockPoisoned)?;
        if let Some(directory) = cache
            .as_mut()
            .filter(|d| d.project == project || project == DEFAULT_WORK_ITEM_PROJECT_ID)
        {
            // Keep deallocation off the write path.
            directory.data_version = None;
        }
        Ok(())
    }

    fn with_directory<T>(
        &self,
        connection: &Connection,
        project: &str,
        read: impl FnOnce(&Directory) -> Result<T, TaskRuntimeError>,
    ) -> Result<T, TaskRuntimeError> {
        // data_version catches commits by other connections. Local member
        // writes invalidate explicitly so unrelated Issue writes stay cheap.
        let data_version = connection
            .prepare_cached("PRAGMA main.data_version")?
            .query_row([], |row| row.get::<_, i64>(0))?;
        let mut cache = self
            .agent_directory
            .lock()
            .map_err(|_| TaskRuntimeError::LockPoisoned)?;
        if let Some(directory) = cache
            .as_ref()
            .filter(|d| d.project == project && d.data_version == Some(data_version))
        {
            return read(directory);
        }
        read(cache.insert(Directory::load(connection, project, data_version)?))
    }

    /// Historic project roles may address a numeric Team ID. An active
    /// project agent's own ID always takes precedence over a legacy alias.
    pub fn project_agent_aliases(
        &self,
        project_id: &str,
        aliases: &HashSet<&str>,
    ) -> Result<HashMap<String, String>, TaskRuntimeError> {
        if aliases.is_empty() {
            return Ok(HashMap::new());
        }
        // A concurrent commit must not combine an old exact-ID miss with
        // a new alias that is already shadowed by an exact ID.
        let mut connection = self.connection()?;
        let snapshot = connection.transaction()?;
        let mut records = read_agents(
            &snapshot,
            project_id,
            &aliases.iter().copied().collect::<Vec<_>>(),
            "a.id",
            |row| Ok((row.get(0)?, row.get::<_, String>(1)?)),
        )?;
        let missing = missing_aliases(aliases, &records);
        if !missing.is_empty() {
            self.with_directory(&snapshot, project_id, |directory| {
                for alias in missing {
                    if let Some(binding) = directory.aliases.get(alias) {
                        let id = binding.as_ref().ok_or_else(ambiguous_alias)?;
                        records.insert(alias.to_owned(), id.clone());
                    }
                }
                Ok(())
            })?;
        }
        snapshot.commit()?;
        Ok(records)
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
        read_agents(&connection, project_id, ids, DISPLAY_NAME, |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
    }

    /// SQLite's lower() is ASCII-only. Use the editor's Unicode folding.
    pub fn project_agent_name_matches(
        &self,
        project_id: &str,
        folded: &HashSet<String>,
    ) -> Result<HashMap<String, Vec<String>>, TaskRuntimeError> {
        if folded.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.connection()?;
        self.with_directory(&connection, project_id, |directory| {
            Ok(folded
                .iter()
                .filter_map(|name| {
                    let matches = directory.names.get(name)?;
                    Some((name.clone(), matches.clone()))
                })
                .collect())
        })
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

// Resolve only numeric role references, within the caller's current snapshot.
// An ambiguous alias must invalidate its own choice without discarding others.
pub(super) fn automation_aliases(
    connection: &Connection,
    project_id: &str,
    role_ids: &HashSet<&str>,
) -> Result<HashMap<String, Option<String>>, TaskRuntimeError> {
    if role_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut records = read_agents(
        connection,
        project_id,
        &role_ids.iter().copied().collect::<Vec<_>>(),
        "a.id",
        |row| Ok((row.get(0)?, Some(row.get(1)?))),
    )?;
    let aliases = missing_aliases(role_ids, &records);
    if !aliases.is_empty() {
        // Dispatch checks exact identities first, including archived or
        // unbound workspace rows. Never authorize a different alias behind one.
        let mut statement = connection.prepare_cached(&format!(
            "SELECT {ALIAS}, a.id {ACTIVE_MEMBERS} AND {ALIAS} IN (
                SELECT wanted.value FROM json_each(?3) wanted
                WHERE NOT EXISTS (SELECT 1 FROM loop_items exact
                    WHERE exact.id=wanted.value AND exact.resource_type='chat_agent'
                      AND exact.deleted_at IS NULL AND exact.cloud_project_id IN (?1,?2))
            )"
        ))?;
        let mut rows = statement.query(params![
            project_id,
            DEFAULT_WORK_ITEM_PROJECT_ID,
            keys(&aliases)?
        ])?;
        while let Some(row) = rows.next()? {
            records
                .entry(row.get(0)?)
                .and_modify(|id| *id = None)
                .or_insert(Some(row.get(1)?));
        }
    }
    Ok(records)
}

pub(super) fn automation_policies(
    connection: &Connection,
    project_id: &str,
    ids: &[&str],
) -> Result<HashMap<String, Value>, TaskRuntimeError> {
    read_agents(connection, project_id, ids, ROUTING, routing)
}

pub(super) fn ambiguous_alias() -> TaskRuntimeError {
    TaskRuntimeError::Invalid("Ambiguous automation agent binding".into())
}

fn missing_aliases<'a, T>(
    role_ids: &HashSet<&'a str>,
    records: &HashMap<String, T>,
) -> Vec<&'a str> {
    role_ids
        .iter()
        .copied()
        .filter(|id| !records.contains_key(*id) && id.parse::<u64>().is_ok())
        .collect()
}

fn read_agents<T>(
    connection: &Connection,
    project_id: &str,
    ids: &[&str],
    projection: &'static str,
    read: impl FnMut(&Row<'_>) -> rusqlite::Result<(String, T)>,
) -> Result<HashMap<String, T>, TaskRuntimeError> {
    let mut statement =
        connection.prepare_cached(&format!("SELECT a.id, {projection} {ACTIVE_AGENTS}"))?;
    let rows = statement.query_map(
        params![keys(ids)?, project_id, DEFAULT_WORK_ITEM_PROJECT_ID],
        read,
    )?;
    Ok(rows.collect::<Result<_, _>>()?)
}

const ALIAS: &str = "CAST(json_extract(a.metadata,'$.wegent_team_id') AS TEXT)";

// Only workspace bindings need to join to a separate source row. Check
// both the binding and its source before exposing a name or legacy ID.
const ACTIVE_MEMBERS: &str = "
    FROM (
        SELECT id, title, name, metadata, status, deleted_at
        FROM loop_items INDEXED BY idx_loop_items_project_type
        WHERE cloud_project_id=?1 AND resource_type='chat_agent'
        UNION ALL
        SELECT source.id, source.title, source.name, source.metadata, source.status, source.deleted_at
        FROM loop_items b INDEXED BY idx_loop_items_project_type
        CROSS JOIN loop_items source ON source.id=b.parent_id
        WHERE b.cloud_project_id=?1 AND b.resource_type='project_team_binding'
          AND b.status='active' AND b.deleted_at IS NULL
          AND b.id='project-team:' || json_array(?1,source.id)
          AND source.resource_type='chat_agent' AND source.cloud_project_id=?2
    ) a WHERE a.deleted_at IS NULL AND a.status='active'";

#[cfg(test)]
#[test]
fn agent_directory_refreshes_unicode_conflicts_and_ambiguous_aliases_across_connections() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    let project = DEFAULT_WORK_ITEM_PROJECT_ID;
    let names = || {
        store
            .project_agent_name_matches(project, &HashSet::from(["équipe".to_owned()]))
            .unwrap()
    };
    let alias = || store.project_agent_aliases(project, &HashSet::from(["42"]));
    let insert = |connection: &Connection, id: &str, display: &str| {
        connection
            .execute(
                "INSERT INTO loop_items(id,resource_type,cloud_project_id,metadata,status,created_at,updated_at)
                 VALUES (?1,'chat_agent',?2,json_object('display_name',?3,'wegent_team_id',42),'active',?4,?4)",
                params![id, project, display, now()],
            )
            .unwrap();
    };

    insert(&store.connection().unwrap(), "first", " ÉQUIPE ");
    assert_eq!(names()["équipe"], ["first"]);
    assert_eq!(alias().unwrap()["42"], "first");

    store
        .create_task(
            project,
            serde_json::from_value(json!({"title": "Unrelated Issue"})).unwrap(),
        )
        .unwrap();
    sqlite_budget::check(&store, "agent names after an Issue write", 1, 0, || {
        assert_eq!(names()["équipe"], ["first"]);
    });

    let other = Connection::open(store.path()).unwrap();
    insert(&other, "second", "équipe");
    assert_eq!(names()["équipe"].len(), 2);
    assert!(matches!(alias(), Err(TaskRuntimeError::Invalid(_))));

    store.archive_chat_agent(project, "first", 1).unwrap();
    assert_eq!(alias().unwrap()["42"], "second");
    assert_eq!(names()["équipe"], ["second"]);

    // Replace the legacy target and introduce an exact ID between reads.
    // The new legacy target is never the correct answer.
    other
        .execute_batch("BEGIN; UPDATE loop_items SET status='archived' WHERE id='second';")
        .unwrap();
    insert(&other, "third", "Third");
    insert(&other, "42", "Direct");
    thread_local! {
        static WRITER: std::cell::RefCell<Option<Connection>> = const { std::cell::RefCell::new(None) };
    }
    WRITER.replace(Some(other));
    store.connection().unwrap().profile(Some(|sql, _| {
        if sql.starts_with("SELECT") {
            if let Some(writer) = WRITER.take() {
                writer.execute_batch("COMMIT").unwrap();
            }
        }
    }));
    assert_eq!(alias().unwrap()["42"], "second");
    assert_eq!(alias().unwrap()["42"], "42");
}
