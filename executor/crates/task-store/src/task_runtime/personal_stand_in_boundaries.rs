//! Ordered intake readiness belongs to the current configuration revision, not to a new edit.
use super::*;
use std::collections::BTreeSet;

pub(in crate::task_runtime) const BOUNDARY_TYPE: &str = "stand_in_ordered_boundary";
const RECEIVER_TYPE: &str = "stand_in_receiver_binding";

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

fn receiver_key(user: i64, key: &str) -> String {
    super::super::stand_in_inbox::stand_in_record_key("stand-in-receiver", &json!([user, key]))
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
    let cleared = connection.execute(
        "DELETE FROM loop_items WHERE id IN (SELECT value FROM json_each(?1))
         AND resource_type=?2 AND json_type(metadata,'$.error')='object'",
        params![json!(keys).to_string(), BOUNDARY_TYPE],
    )?;
    if cleared != 0 {
        bump_readiness_revision(connection, user)?;
    }
    Ok(())
}

fn bump_readiness_revision(connection: &Connection, user: i64) -> Result<(), TaskRuntimeError> {
    // Background source changes must not invalidate user edits to the profile.
    connection.execute(
        "UPDATE loop_items SET sequence_number=COALESCE(sequence_number,0)+1
         WHERE id=?1 AND resource_type='personal_stand_in'",
        params![personal_key(user)],
    )?;
    Ok(())
}

pub(super) fn readiness_revision(
    connection: &Connection,
    user: i64,
    device: &str,
    route: Option<&str>,
) -> Result<String, TaskRuntimeError> {
    let state = connection
        .query_row(
            "SELECT version,status,COALESCE(sequence_number,0) FROM loop_items
             WHERE id=?1 AND resource_type='personal_stand_in'",
            params![personal_key(user)],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(json!([device, route, state]).to_string())
}

fn needs_receiver_binding(source: &Value) -> bool {
    source_uses_ordered_boundary(source)
        && source_provider(source).starts_with("@wegent/dsh-connection-git/")
        && (source["pendingTakeover"] == true || !source["subscriptionId"].is_string())
}

fn needs_boundary(source: &Value) -> bool {
    source_uses_ordered_boundary(source)
        && source["pendingTakeover"] != true
        && ordered_boundary_position(&source["boundary"]).is_none()
}

pub fn source_needs_ordered_boundary(source: &Value) -> bool {
    source_uses_ordered_boundary(source)
        && (source["pendingTakeover"] == true
            || ordered_boundary_position(&source["boundary"]).is_none())
}

pub(super) struct OrderedReadiness<'a> {
    device: &'a str,
    route: Option<&'a str>,
    names: BTreeSet<String>,
}

impl<'a> OrderedReadiness<'a> {
    pub(super) fn new(device: &'a str, route: Option<&'a str>) -> Self {
        Self {
            device,
            route,
            names: BTreeSet::new(),
        }
    }

    fn includes_role(&self, profile_device: Option<&str>, identity: &Value) -> bool {
        let device = &identity["executionDeviceId"];
        let device = if device.is_null() {
            profile_device
        } else {
            device.as_str()
        };
        identity["enabled"] == true
            && device
                .filter(|device| !device.is_empty())
                .is_none_or(|device| device == self.device || Some(device) == self.route)
    }

    fn observe_source(&mut self, source: &Value) {
        if source_needs_ordered_boundary(source) {
            if let Some(name) = source["name"].as_str() {
                self.names.insert(name.to_owned());
            }
        }
    }

    pub(super) fn apply(self, settings: &mut Value) {
        if !self.names.is_empty() {
            settings["initializingSources"] = json!(self.names);
        }
    }
}

pub fn project_stand_in_source_readiness(settings: &mut Value, device: &str, route: Option<&str>) {
    if !settings["lifecycle"]["status"].is_null() {
        return;
    }
    let mut readiness = OrderedReadiness::new(device, route);
    let profile_device = settings["executionDeviceId"].as_str();
    for role in std::iter::once(&settings["primary"])
        .chain(settings["roles"].as_array().into_iter().flatten())
    {
        if readiness.includes_role(profile_device, role) {
            for source in role["connections"].as_array().into_iter().flatten() {
                readiness.observe_source(source);
            }
        }
    }
    readiness.apply(settings);
}

pub(super) fn project(
    connection: &Connection,
    user: i64,
    settings: &mut Value,
    mut readiness: Option<&mut OrderedReadiness<'_>>,
) -> Result<(), TaskRuntimeError> {
    let Some(version) = settings["version"].as_i64() else {
        return Ok(());
    };
    let active = settings["lifecycle"]["status"].is_null();
    if !std::iter::once(&settings["primary"])
        .chain(settings["roles"].as_array().into_iter().flatten())
        .any(|role| {
            role["connections"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|source| {
                    needs_receiver_binding(source)
                        || (active && role["enabled"] == true && needs_boundary(source))
                })
        })
    {
        return Ok(());
    }
    let mut statement = connection.prepare_cached(
        "SELECT resource_type, name, metadata FROM loop_items
         WHERE parent_id=?1 AND version=?2 AND resource_type IN (?3,?4)
           AND (resource_type=?4 OR json_type(metadata,'$.boundary')='object'
                OR (?5 AND json_extract(metadata,'$.error.retryable')=0))",
    )?;
    let rows = statement.query_map(
        params![
            personal_key(user),
            version,
            BOUNDARY_TYPE,
            RECEIVER_TYPE,
            readiness.is_some()
        ],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    )?;
    let mut receivers = std::collections::HashMap::new();
    let mut boundaries = std::collections::HashMap::new();
    for row in rows {
        let (kind, key, metadata) = row?;
        if kind == RECEIVER_TYPE {
            receivers.insert(key, metadata);
        } else {
            boundaries.insert(key, metadata);
        }
    }
    let profile_device = readiness
        .as_ref()
        .and_then(|_| settings["executionDeviceId"].as_str().map(str::to_owned));
    let mut apply = |role: &str, identity: &mut Value| {
        let apply_boundary = active && identity["enabled"] == true;
        let mut local_readiness = readiness.as_deref_mut().filter(|readiness| {
            active && readiness.includes_role(profile_device.as_deref(), identity)
        });
        for source in identity
            .get_mut("connections")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let needs_receiver = needs_receiver_binding(source);
            if !(needs_receiver || (apply_boundary && needs_boundary(source))) {
                continue;
            }
            let key = source_key(role, source);
            if needs_receiver {
                if let Some(record) = matching_record(receivers.get(&key), source) {
                    *source = record["bound"].clone();
                }
            }
            let record = if apply_boundary && source_needs_ordered_boundary(source) {
                matching_record(boundaries.get(&key), source)
            } else {
                None
            };
            if let Some(boundary) = record.as_ref().and_then(|record| record.get("boundary")) {
                source["boundary"] = boundary.clone();
                source.as_object_mut().unwrap().remove("resumePending");
            }
            if let Some(readiness) = local_readiness
                .as_deref_mut()
                .filter(|_| !record.is_some_and(|record| record["error"]["retryable"] == false))
            {
                readiness.observe_source(source);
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

fn matching_record(record: Option<&String>, source: &Value) -> Option<Value> {
    let record = serde_json::from_str::<Value>(record?).ok()?;
    (record["source"] == *source).then_some(record)
}

pub(super) fn remove_previous_versions(
    connection: &Connection,
    user: i64,
    version: &Value,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "DELETE FROM loop_items WHERE parent_id=?1 AND resource_type IN (?2,?3) AND version<>?4",
        params![
            personal_key(user),
            BOUNDARY_TYPE,
            RECEIVER_TYPE,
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
        Ok(self.active_stand_in_ordered_version(user)? == Some(version))
    }

    pub fn active_stand_in_ordered_version(
        &self,
        user: i64,
    ) -> Result<Option<i64>, TaskRuntimeError> {
        let version = self
            .connection()?
            .query_row(
                "SELECT CASE WHEN status='active' THEN version
              WHEN status IS NULL AND json_extract(metadata,'$.lifecycle.status') IS NULL
                AND json_type(metadata,'$.version')='integer'
              THEN json_extract(metadata,'$.version') END
              FROM loop_items WHERE id=?1 AND resource_type='personal_stand_in'",
                params![personal_key(user)],
                |row| row.get::<_, Option<i64>>(0),
            )
            .optional()?;
        Ok(version.unwrap_or(Some(0)))
    }

    pub fn current_pending_stand_in_receiver(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        version: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        let key = source_key(role, source);
        Ok(self.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_items WHERE id=?1 AND resource_type='personal_stand_in'
              AND version=?2 AND status='active')
              AND NOT EXISTS(SELECT 1 FROM loop_items WHERE id=?3 AND version=?2)",
            params![personal_key(user), version.as_i64(), receiver_key(user, &key)],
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
        if stored {
            bump_readiness_revision(&transaction, user)?;
        }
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
        let terminal = retry["error"]["retryable"] == false;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let visibility_changed = terminal
            || transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM loop_items
                 WHERE id=?1 AND resource_type=?2 AND version=?3
                   AND json_extract(metadata,'$.error.retryable')=0)",
                params![
                    record_key(user, &source_key(role, source)),
                    BOUNDARY_TYPE,
                    version.as_i64()
                ],
                |row| row.get::<_, bool>(0),
            )?;
        if write_ordered_record(&transaction, user, role, source, version, retry)?
            && visibility_changed
        {
            bump_readiness_revision(&transaction, user)?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Publish a receiver for the grant from an observed configuration revision.
    pub fn save_stand_in_receiver_binding(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        version: &Value,
        bound: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        let key = source_key(role, source);
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored = transaction.execute(
            "INSERT INTO loop_items(id,resource_type,parent_id,name,version,metadata,created_at,updated_at)
             SELECT ?1,?2,id,?4,?5,?6,?7,?7 FROM loop_items
              WHERE id=?3 AND resource_type='personal_stand_in' AND version=?5
                AND status IS NOT NULL
             ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,version=excluded.version,
              updated_at=excluded.updated_at WHERE loop_items.version<>excluded.version",
            params![receiver_key(user, &key), RECEIVER_TYPE, personal_key(user), key, version.as_i64(),
                    json!({"source":source,"bound":bound}).to_string(), now()],
        )? != 0;
        if stored {
            bump_readiness_revision(&transaction, user)?;
        }
        transaction.commit()?;
        Ok(stored)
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
            AND (CASE WHEN status IS NULL THEN json_extract(metadata,'$.version')=?5
                 AND json_extract(metadata,'$.lifecycle.status') IS NULL
                 ELSE version=?5 AND status='active' END)
         ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,version=excluded.version,
          updated_at=excluded.updated_at WHERE loop_items.version<>excluded.version
            OR json_type(loop_items.metadata,'$.boundary') IS NULL",
        params![record_key(user, &key), BOUNDARY_TYPE, personal_key(user), key, version.as_i64(),
                metadata.to_string(), now()],
    )? != 0)
}
