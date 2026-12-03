//! Ordered intake readiness belongs to the current configuration revision, not to a new edit.
use super::*;

const BOUNDARY_TYPE: &str = "stand_in_ordered_boundary";

fn source_key(role: &str, source: &Value) -> String {
    json!([
        role,
        source_collection_namespace(source),
        source["kind"],
        source["id"]
    ])
    .to_string()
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
        "SELECT name, metadata FROM loop_items WHERE parent_id=?1 AND resource_type=?2 AND version=?3",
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
        boundary: Value,
    ) -> Result<(), TaskRuntimeError> {
        let key = source_key(role, source);
        let id = super::super::stand_in_inbox::stand_in_record_key(
            "stand-in-boundary",
            &json!([user, key]),
        );
        self.connection()?.execute(
            "INSERT INTO loop_items(id, resource_type, parent_id, name, version, metadata, created_at, updated_at)
             SELECT ?1, ?2, id, ?4, ?5, ?6, ?7, ?7 FROM loop_items
              WHERE id=?3 AND resource_type='personal_stand_in'
                AND json_extract(metadata,'$.version')=?5
                AND json_extract(metadata,'$.lifecycle.status') IS NULL
             ON CONFLICT(id) DO NOTHING",
            params![id, BOUNDARY_TYPE, personal_key(user), key, version.as_i64(),
                    json!({"source":source,"boundary":boundary}).to_string(), now()],
        )?;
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
