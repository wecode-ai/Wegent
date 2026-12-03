//! Ordered intake readiness belongs to the current configuration revision, not to a new edit.
use super::*;

pub(in crate::task_runtime) const BOUNDARY_TYPE: &str = "stand_in_ordered_boundary";

fn source_key(role: &str, source: &Value) -> String {
    json!([
        role,
        source_collection_namespace(source),
        source["kind"],
        source["id"]
    ])
    .to_string()
}

fn record_key(user: i64, key: &str) -> String {
    super::super::stand_in_inbox::stand_in_record_key("stand-in-boundary", &json!([user, key]))
}

pub(in crate::task_runtime) fn clear_retry_records(
    connection: &Connection,
    user: i64,
    roles: &[&str],
    source: &Value,
) -> Result<(), TaskRuntimeError> {
    let keys = roles
        .iter()
        .map(|role| record_key(user, &source_key(role, source)))
        .collect::<Vec<_>>();
    connection.execute(
        "DELETE FROM loop_items WHERE id IN (SELECT value FROM json_each(?1))
         AND resource_type=?2 AND json_type(metadata,'$.error')='object'",
        params![json!(keys).to_string(), BOUNDARY_TYPE],
    )?;
    Ok(())
}

fn pending_sources(identity: &Value) -> impl Iterator<Item = &Value> {
    identity["connections"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|source| needs_boundary(source))
}

fn needs_boundary(source: &Value) -> bool {
    source_uses_ordered_boundary(source)
        && source["pendingTakeover"] != true
        && ordered_boundary_position(&source["boundary"]).is_none()
}

pub(super) fn project(
    connection: &Connection,
    user: i64,
    settings: &mut Value,
) -> Result<(), TaskRuntimeError> {
    let Some(version) = settings["version"].as_i64() else {
        return Ok(());
    };
    if !settings["lifecycle"]["status"].is_null()
        || !std::iter::once(&settings["primary"])
            .chain(settings["roles"].as_array().into_iter().flatten())
            .any(|role| role["enabled"] == true && pending_sources(role).next().is_some())
    {
        return Ok(());
    }
    let mut statement = connection.prepare_cached(
        "SELECT name, metadata FROM loop_items WHERE parent_id=?1 AND resource_type=?2 AND version=?3
         AND json_type(metadata,'$.boundary')='object'",
    )?;
    let rows = statement.query_map(params![personal_key(user), BOUNDARY_TYPE, version], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let records = rows.collect::<Result<std::collections::HashMap<_, _>, _>>()?;
    let apply = |role: &str, identity: &mut Value| {
        if identity["enabled"] != true {
            return;
        }
        for source in identity
            .get_mut("connections")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if !needs_boundary(source) {
                continue;
            }
            let Some(record) = records
                .get(&source_key(role, source))
                .and_then(|record| serde_json::from_str::<Value>(record).ok())
            else {
                continue;
            };
            if record["source"] == *source {
                source["boundary"] = record["boundary"].clone();
                source.as_object_mut().unwrap().remove("resumePending");
            }
        }
    };
    if let Some(primary) = settings.get_mut("primary") {
        apply("@primary", primary);
    }
    for role in settings["roles"].as_array_mut().into_iter().flatten() {
        if let Some(id) = role["id"].as_str().map(str::to_owned) {
            apply(&id, role);
        }
    }
    Ok(())
}

pub(super) fn remove_previous_versions(
    connection: &Connection,
    user: i64,
    version: &Value,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "DELETE FROM loop_items WHERE parent_id=?1 AND resource_type=?2 AND version<>?3",
        params![
            personal_key(user),
            BOUNDARY_TYPE,
            version.as_i64().unwrap_or_default()
        ],
    )?;
    Ok(())
}

impl LocalTaskStore {
    pub fn current_stand_in_ordered_version(
        &self,
        user: i64,
        version: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        let Some(version) = version.as_i64() else {
            return Ok(false);
        };
        Ok(self.connection()?.query_row(
            "SELECT COALESCE((SELECT json_extract(metadata,'$.version') IS ?2
              AND json_extract(metadata,'$.lifecycle.status') IS NULL
              FROM loop_items WHERE id=?1 AND resource_type='personal_stand_in'), ?2=0)",
            params![personal_key(user), version],
            |row| row.get(0),
        )?)
    }

    pub fn save_stand_in_ordered_boundary(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        version: &Value,
        boundary: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored = write_ordered_record(
            &transaction,
            user,
            role,
            source,
            version,
            json!({"source":source,"boundary":boundary}),
        )?;
        if stored && source["resumePending"] == true {
            // A resumed reader must start before an unacknowledged local checkpoint.
            super::super::stand_in_inbox::rewind_stand_in_webhook_checkpoint(
                &transaction,
                user,
                source,
                boundary,
            )?;
        }
        transaction.commit()?;
        Ok(stored)
    }

    pub fn stand_in_ordered_retry(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        version: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        let key = source_key(role, source);
        let record: Option<String> = self
            .connection()?
            .query_row(
                "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type=?2 AND version=?3
             AND json_type(metadata,'$.error')='object'",
                params![record_key(user, &key), BOUNDARY_TYPE, version.as_i64()],
                |row| row.get(0),
            )
            .optional()?;
        Ok(record
            .and_then(|record| serde_json::from_str::<Value>(&record).ok())
            .filter(|record| record["source"] == *source)
            .unwrap_or(Value::Null))
    }

    pub fn save_stand_in_ordered_retry(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        version: &Value,
        mut retry: Value,
    ) -> Result<(), TaskRuntimeError> {
        retry["source"] = source.clone();
        retry["userId"] = json!(user);
        retry["roleId"] = json!(role);
        let connection = self.connection()?;
        write_ordered_record(&connection, user, role, source, version, retry)?;
        Ok(())
    }

    /// The receiver already exists upstream. Record its identifiers without touching user drafts.
    pub fn save_stand_in_receiver_binding(
        &self,
        user: i64,
        role_index: Option<usize>,
        source_index: usize,
        version: &Value,
        source: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        let role =
            role_index.map_or_else(|| "$.primary".into(), |index| format!("$.roles[{index}]"));
        let path = format!("{role}.connections[{source_index}]");
        Ok(self.connection()?.execute(
            "UPDATE loop_items SET metadata=json_replace(metadata,?3,json(?4)),updated_at=?5
             WHERE id=?1 AND resource_type='personal_stand_in' AND json_extract(metadata,'$.version')=?2
               AND json_type(metadata,?3)='object'",
            params![personal_key(user), version.as_i64(), path, source.to_string(), now()],
        )? != 0)
    }
}

fn write_ordered_record(
    connection: &Connection,
    user: i64,
    role: &str,
    source: &Value,
    version: &Value,
    metadata: Value,
) -> Result<bool, TaskRuntimeError> {
    let key = source_key(role, source);
    Ok(connection.execute(
        "INSERT INTO loop_items(id, resource_type, parent_id, name, version, metadata, created_at, updated_at)
         SELECT ?1, ?2, id, ?4, ?5, ?6, ?7, ?7 FROM loop_items
          WHERE id=?3 AND resource_type='personal_stand_in'
            AND json_extract(metadata,'$.version')=?5
            AND json_extract(metadata,'$.lifecycle.status') IS NULL
         ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,version=excluded.version,
          updated_at=excluded.updated_at WHERE json_type(loop_items.metadata,'$.boundary') IS NULL",
        params![record_key(user, &key), BOUNDARY_TYPE, personal_key(user), key, version.as_i64(),
                metadata.to_string(), now()],
    )? != 0)
}
