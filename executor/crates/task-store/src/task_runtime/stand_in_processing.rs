//! Durable intake and coordinator commands. Intake never creates Runtime work.
use super::stand_in_inbox::stand_in_record_key;
use super::*;

pub(super) const EVENT: &str = "stand_in_event";
pub(super) const STATE: &str = "stand_in_processing";
pub(super) const ACTION: &str = "stand_in_action";

pub(super) fn write(
    connection: &Connection,
    kind: &str,
    value: &Value,
) -> Result<(), TaskRuntimeError> {
    let indexed = matches!(kind, EVENT | STATE | ACTION | "stand_in_route");
    if indexed {
        connection.execute_batch("SAVEPOINT stand_in_history_write")?;
    }
    let result = write_record(connection, kind, value).and_then(|()| {
        if indexed {
            super::stand_in_history_index::record(connection, kind, value)?;
        }
        Ok(())
    });
    if indexed {
        if result.is_err() {
            connection.execute_batch(
                "ROLLBACK TO stand_in_history_write; RELEASE stand_in_history_write",
            )?;
        } else {
            connection.execute_batch("RELEASE stand_in_history_write")?;
        }
    }
    result
}

fn write_record(
    connection: &Connection,
    kind: &str,
    value: &Value,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?1,?2,?3,?4,?4) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at",
        params![value["id"].as_str(), kind, value.to_string(), now()],
    )?;
    Ok(())
}

pub(super) fn rows(
    connection: &Connection,
    kind: &str,
    user: i64,
) -> Result<Vec<Value>, TaskRuntimeError> {
    let mut statement = connection.prepare("SELECT metadata FROM loop_items WHERE resource_type=?1 AND json_extract(metadata,'$.userId')=?2 ORDER BY created_at,id")?;
    let values = statement.query_map(params![kind, user], |row| row.get::<_, String>(0))?;
    values
        .map(|row| {
            serde_json::from_str(&row?).map_err(|e| TaskRuntimeError::Invalid(e.to_string()))
        })
        .collect()
}

pub(super) fn update_processing_configuration(
    connection: &Connection,
    user: i64,
    before: &Value,
    after: &Value,
) -> Result<(), TaskRuntimeError> {
    if before["primary"] == after["primary"] && before["roles"] == after["roles"] {
        return Ok(());
    }
    let id = format!("stand-in-processing:{user}");
    let mut state = get_item_from(connection, &id, STATE)?
        .map(|row| row.metadata)
        .unwrap_or_else(|| json!({"id":id,"userId":user}));
    // Work may finish before the first poll. Establish its observation boundary
    // in the configuration transaction rather than treating that work as history.
    if !state["observedSince"].is_i64() {
        state["observedSince"] = json!(Utc::now().timestamp_millis());
    }
    super::stand_in_planning::configure(connection, user, &mut state, after)?;
    state["batchId"] = Value::Null;
    state["snapshot"] = Value::Null;
    state["routerSnapshot"] = Value::Null;
    state["error"] = Value::Null;
    state["nextCheckAt"] = json!((Utc::now() + chrono::Duration::minutes(5)).to_rfc3339());
    write(connection, STATE, &state)?;
    for mut action in super::stand_in_processing_queries::pending_actions(connection, user, false)?
        .into_iter()
        .filter(|action| matches!(action["status"].as_str(), Some("pending" | "sending")))
    {
        // An accepted assessment can be ambiguous after a restart. Retain its stable
        // command identity even when configuration revokes its remaining tools.
        if action["kind"] == "assess" && action["status"] == "sending" {
            continue;
        }
        action["status"] = json!("cancelled");
        write(connection, ACTION, &action)?;
    }
    Ok(())
}

impl LocalTaskStore {
    pub fn canonical_connection_event_identity(event: &Value) -> Option<Value> {
        let source = &event["source"];
        let roles = event["roleIds"].as_array()?;
        let provider = source["providerId"].as_str()?;
        let profile = source["profile"]
            .as_str()
            .filter(|value| !value.is_empty())?;
        let object = event["message"]["objectId"]
            .as_str()
            .filter(|value| !value.trim().is_empty())?;
        let version = event["message"]["version"]
            .as_str()
            .filter(|value| !value.trim().is_empty())?;
        if event["kind"] != "connection"
            || event["roleScoped"] != true
            || roles.len() != 1
            || !roles[0].as_str().is_some_and(|id| !id.is_empty())
        {
            return None;
        }
        Some(json!([provider, profile, object, version, roles[0]]))
    }

    pub fn validate_connection_message_version(message: &Value) -> Result<(), TaskRuntimeError> {
        match (message.get("objectId"), message.get("version")) {
            (None, None) => Ok(()),
            (Some(object), Some(version))
                if [object, version].iter().all(|value| {
                    value.as_str().is_some_and(|text| {
                        !text.trim().is_empty()
                            && text.encode_utf16().count() <= 2048
                            && !text.contains('\0')
                    })
                }) =>
            {
                Ok(())
            }
            _ => Err(TaskRuntimeError::Invalid(
                "Connection objectId and version must be nonempty strings supplied together".into(),
            )),
        }
    }

    pub fn enqueue_stand_in_event(
        &self,
        user: i64,
        identity: Value,
        event: Value,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let mut connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let saved = Self::enqueue_event_on(&mut connection, user, identity, event)?;
        connection.commit()?;
        Ok(saved)
    }

    pub fn enqueue_stand_in_work_states(
        &self,
        user: i64,
        changes: &[(String, Value, Value)],
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let mut connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (task, signature, role) in changes {
            Self::enqueue_event_on(
                &mut connection,
                user,
                json!(["work-state", task, signature]),
                json!({"kind":"work_state","taskId":task,"state":signature,"roleIds":[role]}),
            )?;
        }
        connection.commit()?;
        Ok(())
    }

    fn enqueue_event_on(
        connection: &mut rusqlite::Transaction<'_>,
        user: i64,
        identity: Value,
        mut event: Value,
    ) -> Result<Value, TaskRuntimeError> {
        if event["kind"] == "connection" {
            Self::validate_connection_message_version(&event["message"])?;
        }
        let canonical = Self::canonical_connection_event_identity(&event);
        let id = stand_in_record_key("stand-in-event", &json!([user, identity]));
        let binding = json!({"source":event["source"],"at":event["message"]["at"],"position":event["message"]["position"]});
        if let Some(existing) = get_item_from(connection, &id, EVENT)? {
            let mut existing = existing.metadata;
            if existing["userId"] == user
                && existing["status"] == "pending"
                && canonical.as_ref() == Some(&identity)
                && canonical == Self::canonical_connection_event_identity(&existing)
            {
                if !existing["sourceBindings"].is_array() {
                    existing["sourceBindings"] = json!([{"source":existing["source"],"at":existing["message"]["at"],"position":existing["message"]["position"]}]);
                }
                let bindings = existing["sourceBindings"].as_array_mut().unwrap();
                if !bindings.contains(&binding) {
                    bindings.push(binding);
                    write(connection, EVENT, &existing)?;
                }
            }
            return Ok(existing);
        }
        if canonical.as_ref() == Some(&identity) {
            event["sourceBindings"] = json!([binding]);
        }
        event["id"] = json!(id);
        event["userId"] = json!(user);
        event["status"] = json!("pending");
        event["createdAt"] = json!(now());
        write(connection, EVENT, &event)?;
        if event["kind"] == "connection" {
            for role in event["roleIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                super::stand_in_telemetry::connection_received(
                    connection,
                    user,
                    role,
                    &event["source"],
                    &event["message"],
                );
            }
        }
        Ok(event)
    }

    pub fn stand_in_events(&self, user: i64) -> Result<Vec<Value>, TaskRuntimeError> {
        rows(&*self.connection()?, EVENT, user)
    }

    pub fn cancel_pending_calendar_events(
        &self,
        user: i64,
        ids: &[&str],
    ) -> Result<(), TaskRuntimeError> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for batch in ids.chunks(128) {
            let events = super::stand_in_processing_queries::query_values(
                &tx,
                "SELECT e.metadata FROM json_each(?1) ids CROSS JOIN loop_items e ON e.id=ids.value
                 WHERE e.resource_type=?2 AND json_extract(e.metadata,'$.userId')=?3
                 AND json_extract(e.metadata,'$.kind')='calendar'
                 AND json_extract(e.metadata,'$.status')='pending'",
                params![json!(batch).to_string(), EVENT, user],
            )?;
            for mut event in events {
                event["status"] = json!("cancelled");
                write(&tx, EVENT, &event)?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn save_stand_in_event(&self, user: i64, event: &Value) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let id = event["id"].as_str().unwrap_or_default();
        if event["kind"] == "assistant_planning" {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let stored = get_item_from(&tx, id, EVENT)?
                .filter(|row| row.metadata["userId"] == user && event["userId"] == user)
                .ok_or(TaskRuntimeError::TaskNotFound)?
                .metadata;
            if stored["status"] != "pending" {
                return if stored == *event && event["status"] == "handled" {
                    Ok(())
                } else {
                    Err(TaskRuntimeError::VersionConflict)
                };
            }
            if event["status"] == "handled" {
                super::stand_in_planning::complete(&tx, user, event)?;
            }
            write(&tx, EVENT, event)?;
            tx.commit()?;
            return Ok(());
        }
        let existing = get_item_from(&connection, id, EVENT)?;
        if event["userId"] != user || !existing.is_some_and(|row| row.metadata["userId"] == user) {
            return Err(TaskRuntimeError::TaskNotFound);
        }
        write(&connection, EVENT, event)
    }

    /// Retire the assessed command and its recovery gate in one transaction.
    pub fn retire_abandoned_stand_in_assessment(
        &self,
        user: i64,
        device: &str,
        action_id: &str,
        receipt: Value,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut action = get_item_from(&connection, action_id, ACTION)?
            .map(|row| row.metadata)
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        if action["userId"] != user
            || action["kind"] != "assess"
            || !matches!(action["status"].as_str(), Some("sending" | "cancelled"))
            || receipt["state"] != "abandoned"
            || receipt["commandId"] != action["id"]
            || receipt["taskId"] != format!("stand-in-coordinator-{user}")
            || receipt["nativeOutcome"] != "unknown"
            || receipt["ownerResolution"]["userId"] != user
            || receipt["ownerResolution"]["deviceId"] != device
        {
            return Err(TaskRuntimeError::Invalid(
                "Owner resolution does not match this execution".into(),
            ));
        }
        action["status"] = json!("cancelled");
        action["resolution"] = json!("owner_abandoned");
        action["result"] = receipt;
        action["error"] = Value::Null;
        write(&connection, ACTION, &action)?;
        let id = format!("stand-in-processing:{user}");
        let mut state = get_item_from(&connection, &id, STATE)?
            .map(|row| row.metadata)
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        if state["error"]["commandId"] == action["id"]
            && state["error"]["code"] == "coordination_recovery_required"
        {
            state["error"] = Value::Null;
        }
        if state["batchId"] == action["batchId"] {
            state["batchId"] = Value::Null;
            state["snapshot"] = Value::Null;
            state["routerSnapshot"] = Value::Null;
        }
        write(&connection, STATE, &state)?;
        connection.commit()?;
        Ok(action)
    }

    pub fn stand_in_processing_state(&self, user: i64) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        Ok(get_item_from(&connection, &format!("stand-in-processing:{user}"), STATE)?.map(|row| row.metadata).unwrap_or_else(|| json!({"id":format!("stand-in-processing:{user}"),"userId":user,"history":[]})))
    }

    pub fn save_stand_in_processing_state(
        &self,
        user: i64,
        state: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut state = state.clone();
        state["id"] = json!(format!("stand-in-processing:{user}"));
        state["userId"] = json!(user);
        write(&*self.connection()?, STATE, &state)
    }

    pub fn stand_in_actions(&self, user: i64) -> Result<Vec<Value>, TaskRuntimeError> {
        rows(&*self.connection()?, ACTION, user)
    }

    pub fn save_stand_in_action(&self, user: i64, action: &Value) -> Result<(), TaskRuntimeError> {
        let connection = self.connection()?;
        if action["userId"] != user
            || !get_item_from(
                &connection,
                action["id"].as_str().unwrap_or_default(),
                ACTION,
            )?
            .is_some_and(|row| row.metadata["userId"] == user)
        {
            return Err(TaskRuntimeError::TaskNotFound);
        }
        write(&connection, ACTION, action)
    }

    pub fn queue_stand_in_action(
        &self,
        user: i64,
        device: &str,
        batch: &str,
        kind: &str,
        arguments: Value,
    ) -> Result<Value, TaskRuntimeError> {
        let settings = self.personal_stand_in(user, device)?;
        if settings["primary"]["enabled"] == false {
            return Err(TaskRuntimeError::Invalid(
                "The primary stand-in is paused".into(),
            ));
        }
        let state = self.stand_in_processing_state(user)?;
        if state["batchId"] != batch {
            return Err(TaskRuntimeError::StandInCoordinatorUnavailable);
        }
        if !matches!(
            kind,
            "create_work"
                | "continue_work"
                | "ignore_events"
                | "defer_events"
                | "schedule_followup"
                | "suggest_action"
        ) {
            return Err(TaskRuntimeError::Invalid(
                "Unknown coordinator action".into(),
            ));
        }
        if arguments.to_string().len() > 100_000 {
            return Err(TaskRuntimeError::Invalid(
                "Coordinator action is too large".into(),
            ));
        }
        let identity = if kind == "suggest_action" {
            let mut ids = arguments["eventIds"]
                .as_array()
                .cloned()
                .filter(|ids| {
                    !ids.is_empty() && ids.len() <= 100 && ids.iter().all(Value::is_string)
                })
                .ok_or_else(|| {
                    TaskRuntimeError::Invalid(
                        "Suggestions require current connection events".into(),
                    )
                })?;
            ids.sort_by(|left, right| left.as_str().cmp(&right.as_str()));
            ids.dedup();
            json!([user, kind, ids])
        } else {
            json!([user, batch, kind, arguments])
        };
        let id = stand_in_record_key("stand-in-action", &identity);
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if super::personal_stand_in::read_personal(&connection, user, device)?["primary"]["enabled"]
            == false
            || get_item_from(&connection, &format!("stand-in-processing:{user}"), STATE)?
                .is_none_or(|row| row.metadata["batchId"] != batch)
        {
            return Err(TaskRuntimeError::StandInCoordinatorUnavailable);
        }
        if let Some(existing) = get_item_from(&connection, &id, ACTION)? {
            return Ok(existing.metadata);
        }
        if kind == "continue_work"
            && super::stand_in_processing_queries::pending_actions(&connection, user, false)?
                .iter()
                .any(|action| {
                    matches!(action["status"].as_str(), Some("pending" | "sending"))
                        && action["kind"] == kind
                        && action["arguments"]["taskId"] == arguments["taskId"]
                })
        {
            return Err(TaskRuntimeError::Invalid(
                "A follow-up for this work is already waiting".into(),
            ));
        }
        let action = json!({"id":id,"userId":user,"batchId":batch,"kind":kind,"arguments":arguments,"status":"pending","createdAt":now()});
        write(&connection, ACTION, &action)?;
        connection.commit()?;
        Ok(action)
    }

    pub fn ensure_coordinated_work(
        &self,
        user: i64,
        role: &str,
        id: &str,
        source: &Value,
        title: &str,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(existing) = get_item_from(&connection, id, "stand_in_work")? {
            if existing.metadata["userId"] != user || existing.metadata["roleId"] != role {
                return Err(TaskRuntimeError::TaskNotFound);
            }
        } else {
            write(
                &connection,
                "stand_in_work",
                &json!({"id":id,"taskId":id,"userId":user,"roleId":role,"source":source,"title":title,"messageCount":0,"status":"pending","createdAt":now()}),
            )?;
        }
        connection.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestion_identity_deduplicates_evidence_across_batches_and_rewritten_offers() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let settings = store.personal_stand_in(7, "mac").unwrap();
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .save_stand_in_processing_state(7, &json!({"batchId":"first"}))
            .unwrap();
        let first = store
            .queue_stand_in_action(
                7,
                "mac",
                "first",
                "suggest_action",
                json!({"eventIds":["a","b"],"roleId":"default","message":"I can prepare replies"}),
            )
            .unwrap();
        store
            .save_stand_in_processing_state(7, &json!({"batchId":"next"}))
            .unwrap();
        let replay = store
            .queue_stand_in_action(
                7,
                "mac",
                "next",
                "suggest_action",
                json!({"eventIds":["b","a"],"roleId":"default","message":"A rewritten suggestion"}),
            )
            .unwrap();
        assert_eq!(first, replay);
        assert_eq!(store.stand_in_actions(7).unwrap().len(), 1);
        assert!(store.list_stand_in_work(7, None).unwrap().is_empty());
        assert!(store
            .queue_stand_in_action(
                7,
                "mac",
                "next",
                "suggest_action",
                json!({"eventIds":[],"roleId":"default","message":"No evidence"})
            )
            .is_err());
        let different = store
            .queue_stand_in_action(
                7,
                "mac",
                "next",
                "suggest_action",
                json!({"eventIds":["c"],"roleId":"default","message":"New evidence"}),
            )
            .unwrap();
        assert_ne!(first["id"], different["id"]);
    }

    #[test]
    fn conversation_strategy_changes_revoke_pending_commands_and_preserve_timing_and_grants() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"","connections":[{
            "providerId":"example/events","profile":"account","kind":"group","id":"one","name":"One",
            "policy":{"automatic":true,"askBeforeAct":true,"immediate":false,"sessionStrategy":"independent"}
        }]});
        let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .save_stand_in_processing_state(7, &json!({"batchId":"old"}))
            .unwrap();
        store
            .queue_stand_in_action(7, "mac", "old", "create_work", json!({"eventIds":["one"]}))
            .unwrap();
        settings["primary"]["connections"][0]["policy"]["sessionStrategy"] = json!("reuse");
        let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        assert_eq!(
            saved["primary"]["connections"][0]["policy"],
            json!({"automatic":true,"askBeforeAct":true,"immediate":false,"sessionStrategy":"reuse"})
        );
        let state = store.stand_in_processing_state(7).unwrap();
        assert!(state["batchId"].is_null());
        assert!(state["routerSnapshot"].is_null());
        assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "cancelled");
        assert!(store
            .queue_stand_in_action(7, "mac", "old", "create_work", json!({"eventIds":["one"]}))
            .is_err());
    }

    #[test]
    fn connection_timing_changes_cancel_old_commands_and_revoke_old_batch_tools() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        settings["processing"] = json!({"mode":"silent","intervalMinutes":5});
        let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .save_stand_in_processing_state(7, &json!({"batchId":"old"}))
            .unwrap();
        store
            .queue_stand_in_action(
                7,
                "mac",
                "old",
                "ignore_events",
                json!({"eventIds":["event"]}),
            )
            .unwrap();
        settings["roles"][0]["collaboration"]["policy"]["immediate"] = json!(false);
        let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        assert!(store.stand_in_processing_state(7).unwrap()["batchId"].is_null());
        assert_eq!(store.stand_in_actions(7).unwrap()[0]["status"], "cancelled");
        assert!(matches!(
            store.queue_stand_in_action(
                7,
                "mac",
                "old",
                "ignore_events",
                json!({"eventIds":["event"]})
            ),
            Err(TaskRuntimeError::StandInCoordinatorUnavailable)
        ));
        settings["roles"][0]["collaboration"]["policy"]["immediate"] = json!(0);
        assert!(store.save_personal_stand_in(7, "mac", settings).is_err());
    }

    #[test]
    fn intake_is_durable_deduplicated_and_does_not_create_work() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let identity = json!(["provider", "account", "group", "event"]);
        let event = store
            .enqueue_stand_in_event(7, identity.clone(), json!({"text":"hello"}))
            .unwrap();
        assert_eq!(
            event,
            store
                .enqueue_stand_in_event(7, identity.clone(), json!({"text":"duplicate"}))
                .unwrap()
        );
        assert!(store.list_stand_in_work(7, None).unwrap().is_empty());
        assert!(store.stand_in_events(8).unwrap().is_empty());
        assert!(store.save_stand_in_event(8, &event).is_err());
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        assert_eq!(store.stand_in_events(7).unwrap(), vec![event]);
        store
            .enqueue_stand_in_event(8, identity, json!({}))
            .unwrap();
        assert_eq!(store.stand_in_events(7).unwrap().len(), 1);
    }

    #[test]
    fn connection_object_versions_survive_restart_and_preserve_processing_state() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let source = json!({"providerId":"calendar-plugin/events","profile":"account","kind":"calendar","id":"work"});
        let mut event = json!({"kind":"connection","roleScoped":true,"roleIds":["@primary"],"source":source,
            "message":{"id":"delivery-one","objectId":"calendar:work/event:42","version":"v1","text":"Meeting changed","at":"2026-11-05T00:00:00Z"}});
        let identity = LocalTaskStore::canonical_connection_event_identity(&event).unwrap();
        let store = LocalTaskStore::open(&path).unwrap();
        let mut first = store
            .enqueue_stand_in_event(7, identity.clone(), event.clone())
            .unwrap();
        first["status"] = json!("handled");
        store.save_stand_in_event(7, &first).unwrap();
        drop(store);
        let store = LocalTaskStore::open(&path).unwrap();
        event["message"]["id"] = json!("delivery-retry");
        let repeated = store
            .enqueue_stand_in_event(7, identity, event.clone())
            .unwrap();
        assert_eq!(repeated, first);
        event["message"]["version"] = json!("v2");
        let second = store
            .enqueue_stand_in_event(
                7,
                LocalTaskStore::canonical_connection_event_identity(&event).unwrap(),
                event.clone(),
            )
            .unwrap();
        assert_ne!(second["id"], first["id"]);
        assert_eq!(second["status"], "pending");
        assert_eq!(store.stand_in_events(7).unwrap().len(), 2);
        for field in ["providerId", "profile"] {
            let mut isolated = event.clone();
            isolated["source"][field] = json!("another-identity");
            let independent = store
                .enqueue_stand_in_event(
                    7,
                    LocalTaskStore::canonical_connection_event_identity(&isolated).unwrap(),
                    isolated,
                )
                .unwrap();
            assert_ne!(second["id"], independent["id"]);
        }
    }

    #[test]
    fn malformed_connection_versions_are_rejected_before_persistence() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        for message in [
            json!({"objectId":"pr:1"}),
            json!({"version":"1"}),
            json!({"objectId":" ","version":"1"}),
            json!({"objectId":"pr:1","version":1}),
        ] {
            assert!(store
                .enqueue_stand_in_event(
                    7,
                    json!("invalid"),
                    json!({"kind":"connection","message":message})
                )
                .is_err());
        }
        assert!(store.stand_in_events(7).unwrap().is_empty());
    }

    #[test]
    fn commands_are_batch_bound_idempotent_and_require_silent_mode() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        assert!(store
            .queue_stand_in_action(7, "mac", "batch", "ignore_events", json!({}))
            .is_err());
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["processing"] = json!({"mode":"silent","intervalMinutes":5});
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .save_stand_in_processing_state(7, &json!({"batchId":"batch"}))
            .unwrap();
        let action = store
            .queue_stand_in_action(
                7,
                "mac",
                "batch",
                "ignore_events",
                json!({"eventIds":["one"]}),
            )
            .unwrap();
        assert_eq!(
            action,
            store
                .queue_stand_in_action(
                    7,
                    "mac",
                    "batch",
                    "ignore_events",
                    json!({"eventIds":["one"]})
                )
                .unwrap()
        );
        assert!(store
            .queue_stand_in_action(7, "mac", "stale", "ignore_events", json!({}))
            .is_err());
        assert!(store.save_stand_in_action(8, &action).is_err());
    }
}
