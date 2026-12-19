//! Durable, content-free stand-in facts. Identity keys never leave this database.
use super::*;
#[path = "stand_in_message_telemetry.rs"]
mod messages;
pub use messages::MessageDirection;
pub(super) use messages::{connection_received, git_comment_sent};

const RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_EVENTS: i64 = 10_000;

pub struct StandInRunObservation<'a> {
    pub occurred_at: i64,
    pub user: i64,
    pub task: &'a str,
    pub turn: &'a str,
    pub running: bool,
    pub waiting: bool,
    pub result: Option<&'a str>,
    pub origin: &'a Value,
}

pub(super) fn migrate(connection: &Connection) -> Result<(), TaskRuntimeError> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS stand_in_telemetry_policy (
            user_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS stand_in_telemetry_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE,
            occurred_at INTEGER NOT NULL, event_name TEXT NOT NULL, properties TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS stand_in_telemetry_user_sequence
            ON stand_in_telemetry_events(user_id, sequence);
         CREATE TABLE IF NOT EXISTS stand_in_telemetry_runs (
            user_id INTEGER NOT NULL, task_id TEXT NOT NULL,
            run_id TEXT NOT NULL, phase TEXT NOT NULL, started_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL, waiting INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, task_id)
         );",
    )?;
    Ok(())
}

// Older executors write the two-column policy table positionally. Keep its shape stable.
// Existing profiles initialize this additive consent state only during a telemetry write.
fn ensure_consent_cutoff_store(connection: &Connection) -> Result<(), TaskRuntimeError> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS stand_in_telemetry_cutoffs (
            user_id INTEGER PRIMARY KEY, enabled_since INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS stand_in_message_receipts (
            user_id INTEGER NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY (user_id, receipt)
         ) WITHOUT ROWID;",
    )?;
    Ok(())
}

fn consent_allows(connection: &Connection, user: i64, at: i64) -> Result<bool, TaskRuntimeError> {
    if !enabled(connection, user)? {
        return Ok(false);
    }
    ensure_consent_cutoff_store(connection)?;
    let since: Option<i64> = connection
        .query_row(
            "SELECT enabled_since FROM stand_in_telemetry_cutoffs WHERE user_id=?1",
            [user],
            |row| row.get(0),
        )
        .optional()?;
    Ok(since.is_none_or(|since| at >= since))
}

fn enabled(connection: &Connection, user: i64) -> Result<bool, TaskRuntimeError> {
    Ok(connection
        .query_row(
            "SELECT enabled FROM stand_in_telemetry_policy WHERE user_id=?1",
            [user],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(false))
}

fn prune(connection: &Connection, user: i64, at: i64) -> Result<(), TaskRuntimeError> {
    let expired = connection.execute(
        "DELETE FROM stand_in_telemetry_events WHERE user_id=?1 AND occurred_at<?2",
        params![user, at - RETENTION_MS],
    )?;
    let excess = connection.execute(
        "DELETE FROM stand_in_telemetry_events WHERE user_id=?1 AND sequence IN (
            SELECT sequence FROM stand_in_telemetry_events WHERE user_id=?1
            ORDER BY sequence DESC LIMIT -1 OFFSET ?2)",
        params![user, MAX_EVENTS],
    )?;
    connection.execute(
        "DELETE FROM stand_in_telemetry_runs WHERE user_id=?1 AND updated_at<?2",
        params![user, at - RETENTION_MS],
    )?;
    if expired + excess > 0 {
        crate::logging::log_executor_event(
            "stand-in telemetry queue pruned",
            &[("count", (expired + excess).to_string())],
        );
    }
    Ok(())
}

pub(super) fn append(
    connection: &Connection,
    user: i64,
    name: &str,
    properties: &Value,
    at: i64,
) -> Result<(), TaskRuntimeError> {
    if !consent_allows(connection, user, at)? {
        return Ok(());
    }
    append_allowed(connection, user, name, properties, at)
}

fn append_allowed(
    connection: &Connection,
    user: i64,
    name: &str,
    properties: &Value,
    at: i64,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "INSERT INTO stand_in_telemetry_events(user_id,event_id,occurred_at,event_name,properties)
         VALUES(?1,?2,?3,?4,?5)",
        params![
            user,
            Uuid::new_v4().to_string(),
            at,
            name,
            properties.to_string()
        ],
    )?;
    prune(connection, user, at)
}

pub fn origin_properties(origin: &Value) -> Value {
    let identity = if origin["standInId"] == "@primary"
        || (origin["standInId"].is_null() && origin["type"] == "stand_in_identity")
    {
        "primary"
    } else if origin["standInId"].is_string() {
        "role"
    } else {
        "unknown"
    };
    let source = match origin["type"].as_str() {
        Some("stand_in_identity") => "conversation",
        Some("issue_dispatch") => {
            if origin["projectStore"] == "cloud" {
                "cloud_project"
            } else {
                "local_project"
            }
        }
        Some("dingtalk_work") => "dingtalk",
        Some("connection_work") => {
            if origin["sourceProvider"] == personal_stand_in::DINGTALK_PROVIDER {
                "dingtalk"
            } else {
                "connection"
            }
        }
        _ => "unknown",
    };
    let trigger = if source == "conversation" {
        "conversation"
    } else if origin["manual"] == true || origin["trigger"] == "manual" {
        "manual"
    } else {
        "automatic"
    };
    json!({"domain":"stand_in","identity":identity,"source":source,"trigger":trigger,"executor_location":"unknown"})
}

impl LocalTaskStore {
    pub fn configure_stand_in_telemetry(
        &self,
        user: i64,
        allow: bool,
        enabled_since: Option<i64>,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let was_enabled: Option<bool> = tx
            .query_row(
                "SELECT enabled FROM stand_in_telemetry_policy WHERE user_id=?1",
                [user],
                |row| row.get(0),
            )
            .optional()?;
        ensure_consent_cutoff_store(&tx)?;
        let at = Utc::now().timestamp_millis();
        let boundary = if !allow || was_enabled == Some(false) {
            Some(at)
        } else {
            enabled_since.or_else(|| was_enabled.is_none().then_some(at))
        };
        if let Some(since) = boundary {
            tx.execute("INSERT INTO stand_in_telemetry_cutoffs(user_id,enabled_since) VALUES(?1,?2) ON CONFLICT(user_id) DO UPDATE SET enabled_since=MAX(enabled_since,excluded.enabled_since)", params![user,since])?;
        }
        tx.execute("INSERT INTO stand_in_telemetry_policy(user_id,enabled) VALUES(?1,?2) ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled", params![user, allow])?;
        if !allow {
            tx.execute(
                "DELETE FROM stand_in_message_receipts WHERE user_id=?1",
                [user],
            )?;
            tx.execute(
                "DELETE FROM stand_in_telemetry_events WHERE user_id=?1",
                [user],
            )?;
            tx.execute(
                "DELETE FROM stand_in_telemetry_runs WHERE user_id=?1",
                [user],
            )?;
        }
        if allow {
            let since: Option<i64> = tx
                .query_row(
                    "SELECT enabled_since FROM stand_in_telemetry_cutoffs WHERE user_id=?1",
                    [user],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(since) = since {
                tx.execute(
                    "DELETE FROM stand_in_telemetry_events WHERE user_id=?1 AND occurred_at<?2",
                    params![user, since],
                )?;
                tx.execute(
                    "DELETE FROM stand_in_telemetry_runs WHERE user_id=?1 AND updated_at<?2",
                    params![user, since],
                )?;
            }
        }
        prune(&tx, user, Utc::now().timestamp_millis())?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_stand_in_telemetry(&self, user: i64) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        // Cleanup belongs to append/configure; polling the queue must remain read-only.
        let mut statement = connection.prepare("SELECT event_id,occurred_at,event_name,properties FROM stand_in_telemetry_events WHERE user_id=?1 AND occurred_at>=?2 AND sequence IN (SELECT sequence FROM stand_in_telemetry_events WHERE user_id=?1 AND occurred_at>=?2 ORDER BY sequence DESC LIMIT ?3) ORDER BY sequence LIMIT 100")?;
        let items = statement.query_map(params![user, Utc::now().timestamp_millis() - RETENTION_MS, MAX_EVENTS], |row| {
            let raw: String = row.get(3)?;
            let properties = serde_json::from_str::<Value>(&raw).map_err(|error| rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(error)))?;
            Ok(json!({"id":row.get::<_,String>(0)?,"occurredAt":row.get::<_,i64>(1)?,"name":row.get::<_,String>(2)?,"properties":properties}))
        })?.collect::<Result<Vec<_>, _>>()?;
        Ok(json!({"items":items}))
    }

    pub fn ack_stand_in_telemetry(
        &self,
        user: i64,
        ids: &[String],
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for id in ids {
            tx.execute(
                "DELETE FROM stand_in_telemetry_events WHERE user_id=?1 AND event_id=?2",
                params![user, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn record_stand_in_fact(
        &self,
        user: i64,
        name: &str,
        properties: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let at = Utc::now().timestamp_millis();
        let mut connection = self.connection()?;
        if !enabled(&connection, user)? {
            return Ok(());
        }
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        append(&transaction, user, name, properties, at)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn observe_stand_in_run(
        &self,
        observation: StandInRunObservation<'_>,
    ) -> Result<(), TaskRuntimeError> {
        let StandInRunObservation {
            occurred_at: at,
            user,
            task,
            turn,
            running,
            waiting,
            result,
            origin,
        } = observation;
        let mut guard = self.connection()?;
        if !enabled(&guard, user)? {
            return Ok(());
        }
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !consent_allows(&tx, user, at)? {
            return Ok(());
        }
        let previous: Option<(String,String,i64,bool)> = tx.query_row(
            "SELECT run_id,phase,started_at,waiting FROM stand_in_telemetry_runs WHERE user_id=?1 AND task_id=?2",
            params![user,task], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
        ).optional()?;
        let prior = previous.clone();
        let was_waiting = previous.as_ref().is_some_and(|(_, _, _, waiting)| *waiting);
        let fresh = running
            && previous.as_ref().is_none_or(|(id, phase, _, _)| {
                (turn.is_empty() && phase == "completed")
                    || (!turn.is_empty() && !id.is_empty() && id != turn)
            });
        let (mut id, mut phase, started) = if fresh {
            let mut properties = origin_properties(origin);
            if let Some(key) = messages::assistant_key(user, origin) {
                properties["assistant_key"] = json!(key);
            }
            append_allowed(&tx, user, "stand_in_execution_started", &properties, at)?;
            (turn.to_owned(), "running".to_owned(), at)
        } else if let Some((id, phase, started, _)) = previous {
            (id, phase, started)
        } else {
            return Ok(());
        };
        if id.is_empty() && !turn.is_empty() {
            id = turn.to_owned();
        }
        if waiting && !was_waiting {
            append_allowed(
                &tx,
                user,
                "stand_in_execution_waiting",
                &origin_properties(origin),
                at,
            )?;
        }
        if !running && phase != "completed" {
            if let Some(result) = result {
                let mut end = origin_properties(origin);
                end["result"] = json!(result);
                end["duration_ms"] = json!((at - started).clamp(0, RETENTION_MS));
                append_allowed(&tx, user, "stand_in_execution_completed", &end, at)?;
                phase = "completed".into();
            }
        }
        if !fresh
            && prior
                .as_ref()
                .is_some_and(|(old_id, old_phase, _, old_waiting)| {
                    old_id == &id && old_phase == &phase && *old_waiting == waiting
                })
        {
            return Ok(());
        }
        tx.execute("INSERT INTO stand_in_telemetry_runs VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(user_id,task_id) DO UPDATE SET run_id=excluded.run_id,phase=excluded.phase,started_at=excluded.started_at,updated_at=excluded.updated_at,waiting=excluded.waiting",params![user,task,id,phase,started,at,waiting])?;
        tx.commit()?;
        Ok(())
    }
}

/// Record consent-aware configuration changes without treating versions as user edits.
pub(super) fn configuration_changes(
    connection: &Connection,
    user: i64,
    before: &Value,
    after: &Value,
) {
    let identities = |value: &Value| {
        let mut rows = value["roles"].as_array().cloned().unwrap_or_default();
        if value["primary"].is_object() {
            let mut primary = value["primary"].clone();
            primary["id"] = json!("@primary");
            rows.push(primary);
        }
        rows
    };
    let old = identities(before);
    let new = identities(after);
    for role in &new {
        let previous = old.iter().find(|row| row["id"] == role["id"]);
        let mut actions = Vec::new();
        if let Some(previous) = previous {
            if previous["enabled"] != role["enabled"] {
                actions.push(if role["enabled"] == true {
                    "enable"
                } else {
                    "disable"
                });
            }
            let references = |value: &Value| -> HashSet<String> {
                value["connections"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|source| {
                        json!([
                            source["providerId"],
                            source["profile"],
                            source["kind"],
                            source["id"]
                        ])
                        .to_string()
                    })
                    .chain(
                        value["collaboration"]["projects"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(Value::to_string),
                    )
                    .collect()
            };
            let left = references(previous);
            let right = references(role);
            if right.difference(&left).next().is_some() {
                actions.push("connect");
            }
            if left.difference(&right).next().is_some() {
                actions.push("disconnect");
            }
            if [
                "name",
                "prompt",
                "preferences",
                "model",
                "modelOptions",
                "workspace",
                "collaboration",
                "connections",
            ]
            .iter()
            .any(|key| previous[*key] != role[*key])
            {
                actions.push("update");
            }
        } else {
            actions.push("create");
        }
        for action in actions {
            configuration_event(connection, user, &role["id"], action);
        }
    }
    for role in &old {
        if !new.iter().any(|row| row["id"] == role["id"]) {
            configuration_event(connection, user, &role["id"], "delete");
        }
    }
}

fn configuration_event(connection: &Connection, user: i64, id: &Value, action: &str) {
    let mut properties = origin_properties(&json!({"standInId":id,"manual":true}));
    properties["action"] = json!(action);
    if append(
        connection,
        user,
        "stand_in_configuration_succeeded",
        &properties,
        Utc::now().timestamp_millis(),
    )
    .is_err()
    {
        crate::logging::log_executor_event("stand-in configuration telemetry failed", &[]);
    }
}

#[cfg(test)]
#[path = "stand_in_telemetry_tests.rs"]
mod telemetry_tests;
