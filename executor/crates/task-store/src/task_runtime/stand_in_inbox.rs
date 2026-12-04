//! Durable source cursors, message deduplication and role-owned work associations.
use super::personal_stand_in::{
    boundaries::{clear_retry_records, BOUNDARY_TYPE},
    personal_key, source_collection_namespace, source_namespace,
};
use super::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

fn stand_in_source_key(user: i64, source: &Value) -> String {
    stand_in_record_key(
        "stand-in-source",
        &json!([
            user,
            source_collection_namespace(source),
            source["kind"],
            source["id"]
        ]),
    )
}

pub(super) fn rewind_stand_in_webhook_checkpoint(
    connection: &Connection,
    user: i64,
    source: &Value,
    boundary: &Value,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "UPDATE loop_items
         SET metadata=json_set(json_remove(metadata,'$.checkpoint.nextCheckAt'),'$.checkpoint.sequence',?2)
         WHERE id=?1 AND resource_type='stand_in_source'
           AND json_extract(metadata,'$.checkpoint.partition')=?3
           AND json_extract(metadata,'$.checkpoint.sequence')>?2",
        params![
            stand_in_source_key(user, source),
            boundary["sequence"].as_i64(),
            boundary["partition"].as_str(),
        ],
    )?;
    Ok(())
}

enum MessageGrouping<'a> {
    Known(Option<&'a str>),
    Uncertain(Option<&'a str>),
}

#[cfg(test)]
mod git_operation_tests {
    use super::*;
    #[test]
    fn definite_failure_can_retry_without_weakening_uncertain_or_owner_guards() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let action = json!({"profile":"account","instance":"https://github.com","repository":"org/repo","events":["*"]});
        let (id, _) = store
            .begin_git_subscription_operation(7, "hook", "request", &action)
            .unwrap();
        store.fail_unsent_git_operation(8, &id).unwrap();
        assert!(store
            .begin_git_subscription_operation(7, "hook", "new-request", &action)
            .is_err());
        store.fail_unsent_git_operation(7, &id).unwrap();
        let mut changed = action.clone();
        changed["repository"] = json!("other/repo");
        assert!(store
            .begin_git_subscription_operation(7, "hook", "request", &changed)
            .is_err());
        let (retry, previous) = store
            .begin_git_subscription_operation(7, "hook", "request", &action)
            .unwrap();
        assert_eq!(retry, id);
        assert!(previous.is_none());
        assert!(store
            .begin_git_subscription_operation(7, "hook", "new-request", &action)
            .is_err());
        store.fail_unsent_git_operation(7, &id).unwrap();
        assert!(store
            .begin_git_subscription_operation(7, "hook", "new-request", &action)
            .is_ok());
    }
    #[test]
    fn git_canonical_events_deduplicate_across_scopes_but_not_users_or_roles() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let source = json!({"providerId":"@wegent/dsh-connection-git/github","profile":"account","id":"repo","kind":"repository"});
        let mut personal = source.clone();
        personal["id"] = json!("personal");
        personal["kind"] = json!("personal");
        let message = json!({"id":"git-canonical:one","objectId":"comment:one","version":"1","text":"comment","at":"2026-01-01T00:00:00Z"});
        let first = store
            .ingest_stand_in_message(7, "role", &source, &message, None)
            .unwrap();
        let repeated = store
            .ingest_stand_in_message(7, "role", &personal, &message, None)
            .unwrap();
        assert_eq!(first["id"], repeated["id"]);
        assert_eq!(
            store
                .stand_in_messages(7, first["id"].as_str().unwrap())
                .unwrap()
                .len(),
            1
        );
        for (user, role) in [(8, "role"), (7, "other")] {
            let independent = store
                .ingest_stand_in_message(user, role, &personal, &message, None)
                .unwrap();
            assert_ne!(first["id"], independent["id"]);
        }
    }
    #[test]
    fn versioned_messages_keep_new_revisions_and_do_not_reopen_failed_or_completed_work() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let source = json!({"providerId":"any-plugin/events","profile":"account","kind":"repository","id":"42"});
        let mut message = json!({"id":"same-pr","objectId":"repository:42/pr:7","version":"checks-pass","text":"Checks passed","at":"2026-11-05T00:00:00Z"});
        let store = LocalTaskStore::open(&path).unwrap();
        let first = store
            .ingest_stand_in_message(7, "role", &source, &message, None)
            .unwrap();
        let record = store
            .known_stand_in_event_message(7, "role", &source, &message)
            .unwrap()
            .unwrap();
        store
            .update_stand_in_dispatch(
                7,
                first["id"].as_str().unwrap(),
                &[record["recordId"].as_str().unwrap().to_owned()],
                "failed",
                Some("retry later"),
            )
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        message["id"] = json!("new-delivery-same-version");
        let repeated = store
            .ingest_stand_in_message(7, "role", &source, &message, None)
            .unwrap();
        assert_eq!(first["id"], repeated["id"]);
        assert_eq!(repeated["status"], "failed");
        for status in ["sending", "sent"] {
            store
                .update_stand_in_dispatch(
                    7,
                    first["id"].as_str().unwrap(),
                    &[record["recordId"].as_str().unwrap().to_owned()],
                    status,
                    None,
                )
                .unwrap();
            let repeated = store
                .ingest_stand_in_message(7, "role", &source, &message, None)
                .unwrap();
            assert_eq!(first["id"], repeated["id"]);
            assert_eq!(repeated["status"], status);
        }
        message["id"] = json!("same-pr");
        message["version"] = json!("checks-fail");
        let next = store
            .ingest_stand_in_message(7, "role", &source, &message, None)
            .unwrap();
        assert_ne!(first["id"], next["id"]);
        assert_eq!(next["status"], "pending");
        assert_ne!(
            record["recordId"],
            store
                .known_stand_in_event_message(7, "role", &source, &message)
                .unwrap()
                .unwrap()["recordId"]
        );
        assert!(store
            .known_stand_in_event_message(8, "role", &source, &message)
            .unwrap()
            .is_none());
        assert!(store
            .known_stand_in_event_message(7, "other-role", &source, &message)
            .unwrap()
            .is_none());
    }

    #[test]
    fn uncertain_git_writes_cannot_be_replayed_under_a_new_request_id() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let source = json!({"providerId":"@wegent/dsh-connection-git/github","profile":"account","id":"repo","kind":"repository","name":"org/repo"});
        let work = store
            .ingest_stand_in_message(
                7,
                "role",
                &source,
                &json!({"id":"event","text":"task","at":"2026-01-01T00:00:00Z"}),
                None,
            )
            .unwrap();
        let work = work["id"].as_str().unwrap();
        let action =
            json!({"profile":"account","path":"issues/1/comments","body":{"body":"reply"}});
        let (id, prior) = store
            .begin_git_operation(7, work, "request", &action)
            .unwrap();
        assert!(prior.is_none());
        assert!(store
            .begin_git_operation(7, work, "request", &action)
            .is_err());
        assert!(store
            .begin_git_operation(7, work, "new-request", &action)
            .is_err());
        assert!(store
            .begin_git_operation(8, work, "request", &action)
            .is_err());
        let mut disguised = action.clone();
        disguised["generation"] = json!("new-generation");
        disguised["unused"] = json!("not-part-of-the-remote-request");
        assert!(store
            .begin_git_operation(7, work, "another-request", &disguised)
            .is_err());
        let result = json!({"html_url":"https://github.com/org/repo/issues/1#issuecomment-1","updated_at":"2026-01-01T00:00:00Z","canonicalEventId":"git-canonical:sent"});
        store.complete_git_operation(7, &id, &result).unwrap();
        assert_eq!(
            store
                .begin_git_operation(7, work, "request", &action)
                .unwrap()
                .1,
            Some(result)
        );
        assert!(store
            .git_sent_event(7, "account", "git-canonical:sent")
            .unwrap());
        assert!(!store
            .git_sent_event(7, "account", "git-canonical:edited")
            .unwrap());
        assert!(!store
            .git_sent_event(8, "account", "git-canonical:sent")
            .unwrap());
        let candidates = vec!["git-canonical:sent".into(), "git-canonical:edited".into()];
        assert_eq!(
            store.git_sent_events(7, "account", &candidates).unwrap(),
            vec!["git-canonical:sent"]
        );
        assert!(store
            .git_sent_events(8, "account", &candidates)
            .unwrap()
            .is_empty());
        assert!(store
            .git_sent_events(7, "another-account", &candidates)
            .unwrap()
            .is_empty());
    }
}

pub(crate) fn stand_in_record_key(prefix: &str, value: &Value) -> String {
    format!(
        "{prefix}:{:x}",
        Sha256::digest(value.to_string().as_bytes())
    )
}

fn immutable_message_key(user: i64, role: &str, source: &Value, message_id: &Value) -> String {
    stand_in_record_key(
        "stand-in-message",
        &json!([
            user,
            role,
            source_namespace(source),
            source["kind"],
            source["id"],
            message_id
        ]),
    )
}

fn read_record(
    connection: &Connection,
    id: &str,
    kind: &str,
) -> Result<Option<Value>, TaskRuntimeError> {
    Ok(get_item_from(connection, id, kind)?.map(|row| row.metadata))
}

fn write_record(
    connection: &Connection,
    id: &str,
    kind: &str,
    value: &Value,
) -> Result<(), TaskRuntimeError> {
    connection.execute("INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?1,?2,?3,?4,?4) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at",params![id,kind,value.to_string(),now()])?;
    Ok(())
}

fn find_message(
    connection: &Connection,
    user: i64,
    role: &str,
    source: &Value,
    message: &str,
    immutable_only: bool,
) -> Result<Option<Value>, TaskRuntimeError> {
    let raw: Option<String> = connection.query_row(
        "SELECT metadata FROM loop_items WHERE resource_type='stand_in_message' AND json_valid(metadata)
         AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.roleId')=?2
         AND json_extract(metadata,'$.source.profile')=?3 AND json_extract(metadata,'$.source.kind')=?4
         AND json_extract(metadata,'$.source.id')=?5 AND json_extract(metadata,'$.id')=?6
         AND COALESCE(json_extract(metadata,'$.source.providerId'),?7)=?8
         AND (?9=0 OR json_type(metadata,'$.objectId') IS NULL)
         AND COALESCE(json_extract(metadata,'$.source.delegated'),0)=?10
         AND (?10=0 OR json_extract(metadata,'$.source.accountId') IS ?11)
         ORDER BY created_at DESC,id DESC LIMIT 1",
        params![user, role, source["profile"].as_str(), source["kind"].as_str(), source["id"].as_str(), message, super::personal_stand_in::DINGTALK_PROVIDER, super::personal_stand_in::source_provider(source),immutable_only,source["delegated"] == true,source["accountId"].as_str()],
        |row| row.get(0),
    ).optional()?;
    raw.map(|raw| {
        serde_json::from_str(&raw).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    })
    .transpose()
}

fn find_event_message(
    connection: &Connection,
    user: i64,
    role: &str,
    source: &Value,
    message: &Value,
) -> Result<Option<Value>, TaskRuntimeError> {
    LocalTaskStore::validate_connection_message_version(message)?;
    if message.get("objectId").is_none() {
        return find_message(
            connection,
            user,
            role,
            source,
            message["id"].as_str().unwrap_or_default(),
            true,
        );
    }
    let raw: Option<String> = connection.query_row(
        "SELECT metadata FROM loop_items WHERE resource_type='stand_in_message' AND json_valid(metadata)
         AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.roleId')=?2
         AND json_extract(metadata,'$.source.providerId')=?3 AND json_extract(metadata,'$.source.profile')=?4
         AND json_extract(metadata,'$.objectId')=?5 AND json_extract(metadata,'$.version')=?6
         AND COALESCE(json_extract(metadata,'$.source.delegated'),0)=?7
         AND (?7=0 OR json_extract(metadata,'$.source.accountId') IS ?8) LIMIT 1",
        params![user,role,super::personal_stand_in::source_provider(source),source["profile"].as_str(),message["objectId"].as_str(),message["version"].as_str(),source["delegated"] == true,source["accountId"].as_str()], |row|row.get(0)
    ).optional()?;
    raw.map(|raw| {
        serde_json::from_str(&raw).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    })
    .transpose()
}

fn read_stand_in_messages(
    connection: &Connection,
    user: i64,
    work: &str,
) -> Result<Vec<Value>, TaskRuntimeError> {
    let mut statement = connection.prepare_cached(
        "SELECT metadata FROM loop_items INDEXED BY ix_stand_in_work_messages
           WHERE resource_type='stand_in_message' AND json_valid(metadata)
             AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.workId')=?2
         ORDER BY created_at,id",
    )?;
    let rows = statement.query_map(params![user, work], |row| row.get::<_, String>(0))?;
    rows.map(|metadata| {
        serde_json::from_str(&metadata?)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    })
    .collect()
}

fn check_sending_message_count(
    work: &Value,
    count: usize,
    added: usize,
) -> Result<(), TaskRuntimeError> {
    // A missing row may represent an unresolved send. The durable count
    // belongs to this work and is maintained in the same transaction.
    if work["status"] == "sending"
        && work["messageCount"]
            .as_u64()
            .and_then(|count| count.checked_add(added as u64))
            != Some(count as u64)
    {
        return Err(TaskRuntimeError::StandInIncompleteDispatch);
    }
    Ok(())
}

fn refresh_work(
    connection: &Connection,
    work: &mut Value,
    added: usize,
) -> Result<(), TaskRuntimeError> {
    let messages = read_stand_in_messages(
        connection,
        work["userId"].as_i64().unwrap_or_default(),
        work["id"].as_str().unwrap_or_default(),
    )?;
    check_sending_message_count(work, messages.len(), added)?;
    work["messageCount"] = json!(messages.len());
    work["latestMessage"] = messages.last().cloned().unwrap_or(Value::Null);
    let status = ["sending", "needs_grouping", "pending", "failed"]
        .into_iter()
        .find(|status| {
            messages
                .iter()
                .any(|message| message["dispatchStatus"] == *status)
        })
        .unwrap_or("sent");
    work["status"] = json!(status);
    work["updatedAt"] = json!(now());
    write_record(
        connection,
        work["id"].as_str().unwrap(),
        "stand_in_work",
        work,
    )
}

pub(super) fn queue_removed_git_connections(
    connection: &Connection,
    user: i64,
    previous: &Value,
    saved: &Value,
) -> Result<(), TaskRuntimeError> {
    use super::personal_stand_in::stand_in_identities;
    let active: std::collections::HashSet<String> = stand_in_identities(saved)
        .iter()
        .flat_map(|role| role["connections"].as_array().into_iter().flatten())
        .filter_map(|source| source["subscriptionId"].as_str().map(str::to_owned))
        .collect();
    for role in stand_in_identities(previous) {
        for source in role["connections"].as_array().into_iter().flatten() {
            let Some(subscription) = source["subscriptionId"]
                .as_str()
                .filter(|id| !active.contains(*id))
            else {
                continue;
            };
            queue_git_disconnect(connection, user, subscription, &source["generation"])?;
        }
    }
    Ok(())
}

fn queue_git_disconnect(
    connection: &Connection,
    user: i64,
    subscription: &str,
    generation: &Value,
) -> Result<(), TaskRuntimeError> {
    let id = stand_in_record_key("git-disconnect", &json!([user, subscription, generation]));
    write_record(
        connection,
        &id,
        "stand_in_git_disconnect",
        &json!({"id":id,"userId":user,"subscriptionId":subscription,"generation":generation}),
    )
}

impl LocalTaskStore {
    pub fn queue_unbound_git_connection(
        &self,
        user: i64,
        source: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let subscription = source["subscriptionId"].as_str().ok_or_else(|| {
            TaskRuntimeError::Invalid("Missing Git subscription identifier".into())
        })?;
        let connection = self.connection()?;
        queue_git_disconnect(&connection, user, subscription, &source["generation"])
    }
}

pub fn temporary_assistant_packages(
    settings: &Value,
) -> BTreeMap<(String, String), (String, Value)> {
    let mut packages = BTreeMap::new();
    for role in super::personal_stand_in::stand_in_identities(settings) {
        let Some(role_id) = role["id"].as_str() else {
            continue;
        };
        for source in role["connections"].as_array().into_iter().flatten() {
            let Some(provider) = source["providerId"]
                .as_str()
                .filter(|id| id.starts_with("temporary-connection:"))
            else {
                continue;
            };
            let Some((package, _)) = provider.split_once('/') else {
                continue;
            };
            packages.insert(
                (role_id.to_owned(), package.to_owned()),
                (provider.to_owned(), role["executionDeviceId"].clone()),
            );
        }
    }
    packages
}

pub(super) fn queue_removed_temporary_connections(
    connection: &Connection,
    user: i64,
    backend: Option<&str>,
    previous: &Value,
    saved: &Value,
) -> Result<(), TaskRuntimeError> {
    let previous = temporary_assistant_packages(previous);
    if previous.is_empty() {
        return Ok(());
    }
    let retained = temporary_assistant_packages(saved);
    for ((role, package), (provider, device)) in previous {
        if retained
            .get(&(role.clone(), package.clone()))
            .is_some_and(|(_, current)| *current == device)
        {
            continue;
        }
        let id = stand_in_record_key(
            "temporary-connection-cleanup",
            &json!([backend, user, role, package, device]),
        );
        write_record(
            connection,
            &id,
            "stand_in_temporary_connection_cleanup",
            &json!({"id":id,"userId":user,"backend":backend,"roleId":role,"package":package,"providerId":provider,"executionDeviceId":device}),
        )?;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn temporary_cleanup_survives_reopen_and_is_bound_to_account_and_backend() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&path).unwrap();
    let backend = Some("https://backend.example");
    let previous =
        json!({"primary":{"connections":[{"providerId":"temporary-connection:package/provider"}]}});
    {
        let mut guard = store.connection().unwrap();
        let transaction = guard.transaction().unwrap();
        queue_removed_temporary_connections(&transaction, 7, backend, &previous, &json!({}))
            .unwrap();
        transaction.commit().unwrap();
    }
    drop(store);
    let reopened = LocalTaskStore::open(&path).unwrap();
    assert!(reopened
        .pending_temporary_connection_cleanups(8, backend)
        .unwrap()
        .is_empty());
    assert!(reopened
        .pending_temporary_connection_cleanups(7, Some("https://other.example"))
        .unwrap()
        .is_empty());
    let pending = reopened
        .pending_temporary_connection_cleanups(7, backend)
        .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["roleId"], "@primary");
    let id = pending[0]["id"].as_str().unwrap();
    reopened
        .record_temporary_connection_cleanup(id, false)
        .unwrap();
    assert_eq!(
        reopened
            .pending_temporary_connection_cleanups(7, backend)
            .unwrap(),
        pending
    );
    reopened
        .record_temporary_connection_cleanup(id, true)
        .unwrap();
    assert!(reopened
        .pending_temporary_connection_cleanups(7, backend)
        .unwrap()
        .is_empty());
}

impl LocalTaskStore {
    pub fn pending_temporary_connection_cleanups(
        &self,
        user: i64,
        backend: Option<&str>,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT metadata FROM loop_items
             WHERE resource_type='stand_in_temporary_connection_cleanup'
             AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.backend') IS ?2
             ORDER BY updated_at,id LIMIT 8",
        )?;
        let rows = statement.query_map(params![user, backend], |row| row.get::<_, String>(0))?;
        rows.map(|row| {
            serde_json::from_str(&row?).map_err(|e| TaskRuntimeError::Invalid(e.to_string()))
        })
        .collect()
    }

    pub fn record_temporary_connection_cleanup(
        &self,
        id: &str,
        completed: bool,
    ) -> Result<(), TaskRuntimeError> {
        let connection = self.connection()?;
        if completed {
            connection.execute(
                "DELETE FROM loop_items WHERE id=?1 AND resource_type='stand_in_temporary_connection_cleanup'",
                params![id],
            )?;
        } else {
            connection.execute(
                "UPDATE loop_items SET updated_at=?2 WHERE id=?1 AND resource_type='stand_in_temporary_connection_cleanup'",
                params![id, now()],
            )?;
        }
        Ok(())
    }

    pub fn pending_git_disconnects(&self, user: i64) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        super::stand_in_processing::rows(&connection, "stand_in_git_disconnect", user)
    }
    pub fn finish_git_disconnect(&self, id: &str) -> Result<(), TaskRuntimeError> {
        self.connection()?.execute(
            "DELETE FROM loop_items WHERE id=?1 AND resource_type='stand_in_git_disconnect'",
            params![id],
        )?;
        Ok(())
    }
    pub fn begin_git_operation(
        &self,
        user: i64,
        work: &str,
        request: &str,
        action: &Value,
    ) -> Result<(String, Option<Value>), TaskRuntimeError> {
        self.stand_in_work(user, work)?;
        self.begin_git_operation_record(user, work, request, action)
    }
    pub fn begin_git_subscription_operation(
        &self,
        user: i64,
        subscription: &str,
        request: &str,
        action: &Value,
    ) -> Result<(String, Option<Value>), TaskRuntimeError> {
        self.begin_git_operation_record(
            user,
            &format!("subscription:{subscription}"),
            request,
            action,
        )
    }
    fn begin_git_operation_record(
        &self,
        user: i64,
        work: &str,
        request: &str,
        action: &Value,
    ) -> Result<(String, Option<Value>), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = stand_in_record_key("git-operation", &json!([user, work, request]));
        if let Some(row) = read_record(&tx, &id, "stand_in_git_operation")? {
            if row["action"] != *action {
                return Err(TaskRuntimeError::Invalid(
                    "Git operation ID was reused with different contents".into(),
                ));
            }
            if row["status"] == "succeeded" {
                return Ok((id, Some(row["result"].clone())));
            }
            if row["status"] != "failed" {
                return Err(TaskRuntimeError::Invalid(
                    "Git write outcome is uncertain; inspect the remote result before another write".into(),
                ));
            }
        }
        // Only fields that change the remote effect identify an uncertain write.
        // Request IDs, consumer generations and unused arguments cannot bypass it.
        let fields: &[&str] = if work.starts_with("subscription:") {
            &["profile", "instance", "repository", "callbackUrl", "events"]
        } else {
            &[
                "providerId",
                "profile",
                "instance",
                "repository",
                "method",
                "path",
                "body",
            ]
        };
        let mut contents = json!({});
        for field in fields {
            contents[*field] = action[*field].clone();
        }
        if let Some(events) = contents.get_mut("events").and_then(Value::as_array_mut) {
            events.sort_by_key(Value::to_string);
        }
        let action_key = stand_in_record_key("git-action", &contents);
        let uncertain:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM loop_items WHERE resource_type='stand_in_git_operation' AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.workId')=?2 AND json_extract(metadata,'$.actionKey')=?3 AND json_extract(metadata,'$.status')='sending')",params![user,work,action_key],|row|row.get(0))?;
        if uncertain {
            return Err(TaskRuntimeError::Invalid("An identical Git write has an uncertain outcome; changing requestId cannot retry it".into()));
        }
        write_record(
            &tx,
            &id,
            "stand_in_git_operation",
            &json!({"id":id,"userId":user,"workId":work,"action":action,"actionKey":action_key,"status":"sending"}),
        )?;
        tx.commit()?;
        Ok((id, None))
    }

    pub fn complete_git_operation(
        &self,
        user: i64,
        id: &str,
        result: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let mut connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = read_record(&connection, id, "stand_in_git_operation")?
            .filter(|r| r["userId"] == user)
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        row["status"] = json!("succeeded");
        row["result"] = result.clone();
        write_record(&connection, id, "stand_in_git_operation", &row)?;
        super::stand_in_telemetry::git_comment_sent(&mut connection, user, &row["action"], result);
        connection.commit()?;
        Ok(())
    }

    pub fn fail_unsent_git_operation(&self, user: i64, id: &str) -> Result<(), TaskRuntimeError> {
        self.connection()?.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.status','failed') WHERE id=?1 AND resource_type='stand_in_git_operation' AND json_extract(metadata,'$.userId')=?2 AND json_extract(metadata,'$.status')='sending'",
            params![id, user],
        )?;
        Ok(())
    }

    pub fn git_sent_event(
        &self,
        user: i64,
        profile: &str,
        event: &str,
    ) -> Result<bool, TaskRuntimeError> {
        let connection = self.connection()?;
        let found:bool=connection.query_row("SELECT EXISTS(SELECT 1 FROM loop_items WHERE resource_type='stand_in_git_operation' AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.status')='succeeded' AND json_extract(metadata,'$.action.profile')=?2 AND json_extract(metadata,'$.result.canonicalEventId')=?3)",params![user,profile,event],|row|row.get(0))?;
        Ok(found)
    }

    pub fn git_sent_events(
        &self,
        user: i64,
        profile: &str,
        events: &[String],
    ) -> Result<Vec<String>, TaskRuntimeError> {
        if events.is_empty() {
            return Ok(Vec::new());
        }
        let connection = self.connection()?;
        let candidates = json!(events).to_string();
        let mut statement = connection.prepare(
            "SELECT DISTINCT json_extract(metadata,'$.result.canonicalEventId')
             FROM loop_items
             WHERE resource_type='stand_in_git_operation'
               AND json_extract(metadata,'$.status')='succeeded'
               AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.action.profile')=?2
               AND json_extract(metadata,'$.result.canonicalEventId') IN (SELECT value FROM json_each(?3))"
        )?;
        let rows = statement.query_map(params![user, profile, candidates], |row| row.get(0))?;
        rows.map(|row| row.map_err(TaskRuntimeError::from))
            .collect()
    }

    pub fn stand_in_source_errors(
        &self,
        user: i64,
        settings: &Value,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let active_version = settings["lifecycle"]["status"]
            .is_null()
            .then(|| settings["version"].as_i64())
            .flatten();
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT metadata, updated_at, 0 FROM loop_items WHERE resource_type='stand_in_source'
             AND json_extract(metadata,'$.userId')=?1
             AND json_extract(metadata,'$.error') IS NOT NULL
             UNION ALL
             SELECT metadata, updated_at, 1 FROM loop_items
              WHERE parent_id=?2 AND resource_type=?3 AND version=?4
              AND json_type(metadata,'$.error')='object'
             ORDER BY updated_at DESC",
        )?;
        let rows = statement.query_map(
            params![user, personal_key(user), BOUNDARY_TYPE, active_version],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(2)?)),
        )?;
        let mut seen = std::collections::HashSet::new();
        let mut pending_grants = None;
        let mut errors = Vec::new();
        for row in rows {
            let (metadata, ordered) = row?;
            let state: Value = serde_json::from_str(&metadata)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            if ordered {
                let grants = pending_grants.get_or_insert_with(|| {
                    settings["roles"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|role| Some((role["id"].as_str()?, role)))
                        .chain(std::iter::once(("@primary", &settings["primary"])))
                        .filter(|(_, role)| role["enabled"] == true)
                        .map(|(id, role)| {
                            let grants = role["connections"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter(|source| {
                                    super::personal_stand_in::source_needs_ordered_boundary(source)
                                })
                                .collect::<std::collections::HashSet<_>>();
                            (id, grants)
                        })
                        .collect::<std::collections::HashMap<_, _>>()
                });
                if !state["roleId"]
                    .as_str()
                    .and_then(|role| grants.get(role))
                    .is_some_and(|grants| grants.contains(&state["source"]))
                {
                    continue;
                }
            }
            if seen.insert(stand_in_source_key(user, &state["source"])) {
                errors.push(state);
            }
        }
        Ok(errors)
    }
    pub fn stand_in_source(&self, user: i64, source: &Value) -> Result<Value, TaskRuntimeError> {
        let key = stand_in_source_key(user, source);
        let connection = self.connection()?;
        Ok(read_record(&connection, &key, "stand_in_source")?.unwrap_or(Value::Null))
    }

    pub fn save_stand_in_source(
        &self,
        user: i64,
        source: &Value,
        state: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let key = stand_in_source_key(user, source);
        let mut state = state.clone();
        state["userId"] = json!(user);
        state["source"] = source.clone();
        let connection = self.connection()?;
        write_record(&connection, &key, "stand_in_source", &state)
    }

    pub fn acknowledge_stand_in_source_error(
        &self,
        user: i64,
        roles: &[&str],
        source: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let key = stand_in_source_key(user, source);
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(mut current) = read_record(&transaction, &key, "stand_in_source")? {
            if let Some(state) = current.as_object_mut() {
                state.remove("error");
            }
            write_record(&transaction, &key, "stand_in_source", &current)?;
        }
        clear_retry_records(&transaction, user, roles, source)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn stand_in_work(&self, user: i64, id: &str) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        read_record(&connection, id, "stand_in_work")?
            .filter(|work| work["userId"] == user)
            .ok_or(TaskRuntimeError::TaskNotFound)
    }

    pub fn list_stand_in_work(
        &self,
        user: i64,
        role: Option<&str>,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare("SELECT metadata FROM loop_items WHERE resource_type='stand_in_work' AND json_extract(metadata,'$.userId')=?1 AND (?2 IS NULL OR json_extract(metadata,'$.roleId')=?2) ORDER BY updated_at DESC")?;
        let rows = statement.query_map(params![user, role], |row| row.get::<_, String>(0))?;
        rows.map(|raw| {
            serde_json::from_str(&raw?)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
        })
        .collect()
    }

    pub fn stand_in_messages(&self, user: i64, work: &str) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let snapshot = connection.unchecked_transaction()?;
        let record = read_record(&snapshot, work, "stand_in_work")?
            .filter(|record| record["userId"] == user)
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        let messages = read_stand_in_messages(&snapshot, user, work)?;
        check_sending_message_count(&record, messages.len(), 0)?;
        snapshot.commit()?;
        Ok(messages)
    }

    /// Recovery only needs records that can dispatch or block a dispatch.
    pub fn stand_in_active_work_messages(
        &self,
        user: i64,
        work: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let snapshot = connection.unchecked_transaction()?;
        let Some(record) = read_record(&snapshot, work, "stand_in_work")?
            .filter(|record| record["userId"] == user)
        else {
            return Ok(Vec::new());
        };
        if record["status"] == "sending" {
            // Check for missing or invalid rows in the same snapshot. Settled
            // messages only contribute to the count and are never deserialized.
            let count = snapshot
                .prepare_cached(
                    "SELECT count(*) FROM loop_items INDEXED BY ix_stand_in_work_messages
                 WHERE resource_type='stand_in_message' AND json_valid(metadata)
                 AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.workId')=?2",
                )?
                .query_row(params![user, work], |row| row.get(0))?;
            check_sending_message_count(&record, count, 0)?;
        }
        let messages = super::stand_in_processing_queries::query_values(
            &snapshot,
            "SELECT metadata FROM loop_items INDEXED BY ix_stand_in_active_work_messages
             WHERE resource_type='stand_in_message' AND CASE WHEN json_valid(metadata)
               THEN json_extract(metadata,'$.dispatchStatus') IN ('pending','sending','needs_grouping') ELSE 0 END
             AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.workId')=?2
             ORDER BY created_at,id",
            params![user, work],
        )?;
        snapshot.commit()?;
        Ok(messages)
    }

    /// Page by immutable work ID. A role selects pending work for dispatch, while
    /// receipt recovery also visits sending work belonging to disabled roles.
    pub fn stand_in_work_recovery_page(
        &self,
        user: i64,
        role: Option<&str>,
        after: &str,
        limit: usize,
    ) -> Result<Vec<(String, Option<Value>)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let sql = if role.is_some() {
            // A grouping message from another source can mask pending messages
            // in the stored summary. Probe the pending index once per work.
            // Unary + removes the column affinity so SQLite seeks both index keys.
            "SELECT work.id, CASE WHEN EXISTS (
               SELECT 1 FROM loop_items pending INDEXED BY ix_stand_in_pending_messages
               WHERE pending.resource_type='stand_in_message' AND CASE WHEN json_valid(pending.metadata)
                 THEN json_extract(pending.metadata,'$.dispatchStatus')='pending' ELSE 0 END
               AND json_extract(pending.metadata,'$.userId')=?1
               AND json_extract(pending.metadata,'$.workId')=+work.id
             ) THEN work.metadata END
             FROM loop_items work INDEXED BY ix_stand_in_pending_role_work
             WHERE work.resource_type='stand_in_work' AND CASE WHEN json_valid(work.metadata)
               THEN json_extract(work.metadata,'$.status') IN ('pending','needs_grouping') ELSE 0 END
             AND json_extract(work.metadata,'$.userId')=?1
             AND json_extract(work.metadata,'$.roleId')=?4 AND work.id>?2
             ORDER BY work.id LIMIT ?3"
        } else {
            "SELECT id, metadata FROM loop_items INDEXED BY ix_stand_in_sending_work_page
             WHERE resource_type='stand_in_work' AND CASE WHEN json_valid(metadata)
               THEN json_extract(metadata,'$.status')='sending' ELSE 0 END
             AND json_extract(metadata,'$.userId')=?1 AND id>?2 AND ?4 IS NULL
             ORDER BY id LIMIT ?3"
        };
        let mut statement = connection.prepare_cached(sql)?;
        let rows = statement.query_map(params![user, after, limit, role], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?;
        rows.map(|row| {
            let (id, raw) = row?;
            let work = raw
                .map(|raw| serde_json::from_str(&raw))
                .transpose()
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, work))
        })
        .collect()
    }

    pub fn known_stand_in_message(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        message: &str,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        find_message(&connection, user, role, source, message, false)
    }

    pub fn known_stand_in_event_message(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        message: &Value,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        find_event_message(&*self.connection()?, user, role, source, message)
    }

    pub fn ingest_stand_in_message(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        message: &Value,
        work_id: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        self.ingest_stand_in_message_record(
            user,
            role,
            source,
            message,
            MessageGrouping::Known(work_id),
        )
    }

    pub fn ingest_ungrouped_stand_in_message(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        message: &Value,
        error: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        self.ingest_stand_in_message_record(
            user,
            role,
            source,
            message,
            MessageGrouping::Uncertain(error),
        )
    }

    fn ingest_stand_in_message_record(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        message: &Value,
        grouping: MessageGrouping<'_>,
    ) -> Result<Value, TaskRuntimeError> {
        if source["delegated"] == true {
            return Err(TaskRuntimeError::Invalid(
                "DingTalk delegation has been removed".into(),
            ));
        }
        let (work_id, status, error) = match grouping {
            MessageGrouping::Known(id) => (id, "pending", None),
            MessageGrouping::Uncertain(error) => (None, "needs_grouping", error),
        };
        let mut guard = self.connection()?;
        let mut connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::validate_connection_message_version(message)?;
        let key = if message.get("objectId").is_some() {
            stand_in_record_key(
                "stand-in-message",
                &json!([
                    user,
                    role,
                    super::personal_stand_in::source_provider(source),
                    if source["delegated"] == true {
                        source_namespace(source)
                    } else {
                        source["profile"].clone()
                    },
                    message["objectId"],
                    message["version"]
                ]),
            )
        } else {
            immutable_message_key(user, role, source, &message["id"])
        };
        if let Some(existing) = find_event_message(&connection, user, role, source, message)? {
            let result = read_record(
                &connection,
                existing["workId"].as_str().unwrap_or_default(),
                "stand_in_work",
            )?
            .ok_or(TaskRuntimeError::TaskNotFound)?;
            connection.commit()?;
            return Ok(result);
        }
        let mut work = if let Some(id) = work_id {
            read_record(&connection, id, "stand_in_work")?
                .filter(|work| {
                    work["userId"] == user
                        && work["roleId"] == role
                        && same_delegated_scope(&work["source"], source)
                })
                .ok_or(TaskRuntimeError::TaskNotFound)?
        } else {
            let id = format!("stand-in-work-{}", Uuid::new_v4());
            json!({"id":id,"userId":user,"roleId":role,"source":source,"title":message["text"].as_str().unwrap_or("DingTalk message").chars().take(80).collect::<String>(),"taskId":id,"messageCount":0,"status":"pending","createdAt":now()})
        };
        let mut record = message.clone();
        record["recordId"] = json!(key);
        record["userId"] = json!(user);
        record["roleId"] = json!(role);
        record["workId"] = work["id"].clone();
        record["source"] = source.clone();
        record["dispatchStatus"] = json!(status);
        record["dispatchFailureCount"] = json!(0);
        if status == "needs_grouping" {
            work["error"] = json!(error);
        }
        // Preserve the identity of an unreadable duplicate. Replacing its row
        // would allow an unresolved message to be dispatched as new work.
        connection.execute(
            "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
             VALUES (?1,'stand_in_message',?2,?3,?3)",
            params![key, record.to_string(), now()],
        )?;
        super::stand_in_telemetry::connection_received(
            &mut connection,
            user,
            role,
            source,
            message,
        );
        refresh_work(&connection, &mut work, 1)?;
        connection.commit()?;
        Ok(work)
    }

    pub const STAND_IN_DISPATCH_FAILURE_LIMIT: u64 = 3;

    pub fn stand_in_dispatch_failure_count(record: &Value, legacy_failed: bool) -> u64 {
        record["dispatchFailureCount"]
            .as_u64()
            .unwrap_or(u64::from(legacy_failed))
    }

    pub fn update_stand_in_dispatch(
        &self,
        user: i64,
        work: &str,
        ids: &[String],
        status: &str,
        error: Option<&str>,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut work = read_record(&connection, work, "stand_in_work")?
            .filter(|work| work["userId"] == user)
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        for id in ids {
            let mut message = read_record(&connection, id, "stand_in_message")?
                .filter(|message| message["userId"] == user && message["workId"] == work["id"])
                .ok_or(TaskRuntimeError::TaskNotFound)?;
            let failures = Self::stand_in_dispatch_failure_count(
                &message,
                message["dispatchStatus"] == "failed",
            );
            if status == "failed" {
                message["dispatchFailureCount"] = json!(failures.saturating_add(1));
            } else if message["dispatchStatus"] == "failed" {
                message["dispatchFailureCount"] = json!(failures);
            }
            message["dispatchStatus"] = json!(status);
            write_record(&connection, id, "stand_in_message", &message)?;
        }
        work["error"] = json!(error);
        refresh_work(&connection, &mut work, 0)?;
        connection.commit()?;
        Ok(())
    }

    pub fn adjust_stand_in_message(
        &self,
        user: i64,
        work: &str,
        message_id: &str,
        target: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        self.organize_stand_in_messages(user, work, &[message_id.to_owned()], target)
    }

    pub fn organize_stand_in_messages(
        &self,
        user: i64,
        work: &str,
        ids: &[String],
        target: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        if ids.is_empty()
            || ids.len() > 1000
            || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
        {
            return Err(TaskRuntimeError::Invalid(
                "Select unique messages to organize".into(),
            ));
        }
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut source = read_record(&connection, work, "stand_in_work")?
            .filter(|work| work["userId"] == user)
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        let mut messages = ids
            .iter()
            .map(|id| {
                read_record(&connection, id, "stand_in_message")?
                    .filter(|row| row["userId"] == user && row["workId"] == work)
                    .ok_or(TaskRuntimeError::TaskNotFound)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut destination = if let Some(target) = target {
            read_record(&connection, target, "stand_in_work")?
                .filter(|row| {
                    row["userId"] == user
                        && row["roleId"] == source["roleId"]
                        && row["id"] != source["id"]
                        && same_delegated_scope(&row["source"], &source["source"])
                })
                .ok_or(TaskRuntimeError::TaskNotFound)?
        } else {
            let id = format!("stand-in-work-{}", Uuid::new_v4());
            let message = &messages[0];
            json!({"id":id,"taskId":id,"userId":user,"roleId":source["roleId"],"source":message["source"],"title":message["text"].as_str().unwrap_or_default().chars().take(80).collect::<String>(),"messageCount":0,"status":"pending","createdAt":now()})
        };
        if source["status"] == "sending" || destination["status"] == "sending" {
            return Err(TaskRuntimeError::Invalid(
                "Wait for active work to finish before organizing messages".into(),
            ));
        }
        for (id, message) in ids.iter().zip(messages.iter_mut()) {
            if message.get("originalWorkId").is_none() {
                message["originalWorkId"] = source["id"].clone();
            }
            message["workId"] = destination["id"].clone();
            // Organization never authorizes replay of completed effects.
            let failed = message["dispatchStatus"] == "failed";
            let failures = Self::stand_in_dispatch_failure_count(message, failed);
            if failed {
                message["dispatchFailureCount"] = json!(failures);
            }
            if failures < Self::STAND_IN_DISPATCH_FAILURE_LIMIT
                && matches!(
                    message["dispatchStatus"].as_str(),
                    Some("pending" | "needs_grouping" | "failed")
                )
            {
                message["dispatchStatus"] = json!("pending");
            }
            write_record(&connection, id, "stand_in_message", message)?;
        }
        refresh_work(&connection, &mut source, 0)?;
        refresh_work(&connection, &mut destination, 0)?;
        connection.commit()?;
        Ok(destination)
    }
}

fn same_delegated_scope(left: &Value, right: &Value) -> bool {
    if left["delegated"] != true && right["delegated"] != true {
        return true;
    }
    [
        "delegated",
        "providerId",
        "profile",
        "accountId",
        "kind",
        "id",
    ]
    .iter()
    .all(|key| left[*key] == right[*key])
}

#[cfg(test)]
mod organization_tests {
    use super::*;

    #[test]
    fn recovery_pages_skip_settled_history_and_tolerate_invalid_legacy_rows() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let connection = store.connection().unwrap();
        connection
            .execute_batch(
                "DROP INDEX ix_stand_in_work_messages;
             DROP INDEX ix_stand_in_pending_messages;
             DROP INDEX ix_stand_in_sending_work_page;
             CREATE INDEX ix_stand_in_sending_work
             ON loop_items(json_extract(metadata,'$.userId'))
             WHERE resource_type='stand_in_work' AND
               CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.status')='sending' ELSE 0 END;
             INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
             VALUES ('broken-work','stand_in_work','{broken','1','1'),
                    ('broken-message','stand_in_message','{broken','1','1');",
            )
            .unwrap();
        for (id, user, work_status, message_status) in [
            ("pending", 7, "needs_grouping", "pending"),
            ("sending", 7, "sending", "sending"),
            ("settled", 7, "sent", "sent"),
            ("foreign", 8, "pending", "pending"),
        ] {
            write_record(
                &connection,
                id,
                "stand_in_work",
                &json!({
                    "id":id,"userId":user,"roleId":"review","status":work_status
                }),
            )
            .unwrap();
            write_record(
                &connection,
                &format!("{id}-message"),
                "stand_in_message",
                &json!({
                    "workId":id,"userId":user,"dispatchStatus":message_status
                }),
            )
            .unwrap();
        }
        drop(connection);
        drop(store);

        let store = LocalTaskStore::open(path).unwrap();
        let sending = store.stand_in_work_recovery_page(7, None, "", 2).unwrap();
        let pending = store
            .stand_in_work_recovery_page(7, Some("review"), "", 2)
            .unwrap();
        assert_eq!(sending.len(), 1);
        assert_eq!(sending[0].0, "sending");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].0, "pending");
        assert!(pending[0].1.is_some());
        let old_index_exists: bool = store
            .connection()
            .unwrap()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='ix_stand_in_sending_work')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!old_index_exists);
        assert_eq!(store.stand_in_messages(7, "settled").unwrap().len(), 1);
    }

    #[test]
    fn unreadable_sending_message_blocks_pending_dispatch() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let source = json!({"id":"group","profile":"owner","kind":"group"});
        let first = json!({"id":"in-flight","text":"First"});
        let work = store
            .ingest_stand_in_message(7, "review", &source, &first, None)
            .unwrap();
        let work = work["id"].as_str().unwrap();
        let first_id = store.stand_in_messages(7, work).unwrap()[0]["recordId"]
            .as_str()
            .unwrap()
            .to_owned();
        store
            .update_stand_in_dispatch(7, work, std::slice::from_ref(&first_id), "sending", None)
            .unwrap();
        store
            .ingest_stand_in_message(7, "review", &source, &json!({"id":"next"}), Some(work))
            .unwrap();
        let pending_id = store
            .known_stand_in_message(7, "review", &source, "next")
            .unwrap()
            .unwrap()["recordId"]
            .as_str()
            .unwrap()
            .to_owned();
        for metadata in [Some("{broken"), None] {
            store
                .connection()
                .unwrap()
                .execute(
                    "UPDATE loop_items SET metadata=?1 WHERE id=?2",
                    params![metadata, first_id],
                )
                .unwrap();
            assert!(matches!(
                store.stand_in_messages(7, work),
                Err(TaskRuntimeError::StandInIncompleteDispatch)
            ));
            assert!(matches!(
                store.stand_in_active_work_messages(7, work),
                Err(TaskRuntimeError::StandInIncompleteDispatch)
            ));
            assert!(matches!(
                store.update_stand_in_dispatch(
                    7,
                    work,
                    std::slice::from_ref(&pending_id),
                    "sending",
                    None
                ),
                Err(TaskRuntimeError::StandInIncompleteDispatch)
            ));
            assert!(store
                .ingest_stand_in_message(7, "review", &source, &first, None)
                .is_err());
            assert!(matches!(
                store.ingest_stand_in_message(
                    7,
                    "review",
                    &source,
                    &json!({"id":"another"}),
                    Some(work)
                ),
                Err(TaskRuntimeError::StandInIncompleteDispatch)
            ));
            let pending = store
                .known_stand_in_message(7, "review", &source, "next")
                .unwrap()
                .unwrap();
            assert_eq!(pending["dispatchStatus"], "pending");
        }
        for user in [7, 8] {
            let healthy = store
                .ingest_stand_in_message(user, "review", &source, &json!({"id":"healthy"}), None)
                .unwrap();
            let healthy = healthy["id"].as_str().unwrap();
            let messages = store.stand_in_messages(user, healthy).unwrap();
            let id = messages[0]["recordId"].as_str().unwrap().to_owned();
            store
                .update_stand_in_dispatch(user, healthy, &[id], "sending", None)
                .unwrap();
            assert_eq!(
                store.stand_in_messages(user, healthy).unwrap()[0]["dispatchStatus"],
                "sending"
            );
            assert_eq!(
                store.stand_in_active_work_messages(user, healthy).unwrap()[0]["dispatchStatus"],
                "sending"
            );
        }
    }

    #[test]
    fn recovery_selects_sending_work_and_pending_messages_without_completed_history() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        {
            let connection = store.connection().unwrap();
            for (id, user, role, status) in [
                ("sending", 7, "disabled", "sending"),
                ("masked", 7, "enabled", "needs_grouping"),
                ("blocked", 7, "enabled", "needs_grouping"),
                ("disabled", 7, "disabled", "pending"),
                ("completed", 7, "enabled", "sent"),
                ("other-user", 8, "enabled", "sending"),
            ] {
                write_record(
                    &connection,
                    id,
                    "stand_in_work",
                    &json!({"id":id,"userId":user,"roleId":role,"status":status,"messageCount":1}),
                )
                .unwrap();
            }
            for (id, user, work, status) in [
                ("pending", 7, "masked", "pending"),
                ("also-pending", 7, "masked", "pending"),
                ("grouping", 7, "masked", "needs_grouping"),
                ("blocked-grouping", 7, "blocked", "needs_grouping"),
                ("disabled-pending", 7, "disabled", "pending"),
                ("other-account", 8, "masked", "pending"),
                ("in-flight", 7, "sending", "sending"),
                ("sent", 7, "completed", "sent"),
                ("unrelated", 8, "completed", "pending"),
                ("cross-owner-reference", 7, "other-user", "pending"),
            ] {
                write_record(
                    &connection,
                    id,
                    "stand_in_message",
                    &json!({"userId":user,"workId":work,"dispatchStatus":status}),
                )
                .unwrap();
            }
            for index in 0..128 {
                write_record(
                    &connection,
                    &format!("history-{index}"),
                    "stand_in_message",
                    &json!({"userId":7,"workId":"masked","dispatchStatus":"sent"}),
                )
                .unwrap();
            }
        }
        let sending = store.stand_in_work_recovery_page(7, None, "", 1).unwrap();
        assert_eq!(sending.len(), 1);
        assert_eq!(sending[0].0, "sending");
        assert_eq!(sending[0].1.as_ref().unwrap()["roleId"], "disabled");
        assert!(store
            .stand_in_work_recovery_page(7, None, "sending", 1)
            .unwrap()
            .is_empty());
        let first = store
            .stand_in_work_recovery_page(7, Some("enabled"), "", 1)
            .unwrap();
        assert_eq!(first, vec![("blocked".to_owned(), None)]);
        let second = store
            .stand_in_work_recovery_page(7, Some("enabled"), &first[0].0, 1)
            .unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].0, "masked");
        assert_eq!(second[0].1.as_ref().unwrap()["status"], "needs_grouping");
        assert!(store
            .stand_in_work_recovery_page(7, Some("enabled"), &second[0].0, 1)
            .unwrap()
            .is_empty());
        let active = store.stand_in_active_work_messages(7, "masked").unwrap();
        assert_eq!(active.len(), 3);
        assert!(active.iter().all(|message| message["userId"] == 7));
        assert_eq!(
            active
                .iter()
                .filter(|row| row["dispatchStatus"] == "pending")
                .count(),
            2
        );
        assert_eq!(
            store.stand_in_active_work_messages(7, "sending").unwrap()[0]["dispatchStatus"],
            "sending"
        );
        assert!(store
            .stand_in_active_work_messages(7, "other-user")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn dispatch_failures_survive_reopening_and_regrouping() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let work = store
            .ingest_stand_in_message(
                7,
                "review",
                &json!({"id":"group","profile":"owner","kind":"group"}),
                &json!({"id":"one","text":"First"}),
                None,
            )
            .unwrap();
        let id = work["id"].as_str().unwrap();
        let record = store.stand_in_messages(7, id).unwrap().remove(0);
        let ids = [record["recordId"].as_str().unwrap().to_owned()];
        for _ in 0..LocalTaskStore::STAND_IN_DISPATCH_FAILURE_LIMIT {
            store
                .update_stand_in_dispatch(7, id, &ids, "sending", None)
                .unwrap();
            store
                .update_stand_in_dispatch(7, id, &ids, "failed", Some("Dispatch failed"))
                .unwrap();
        }
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        let destination = store.organize_stand_in_messages(7, id, &ids, None).unwrap();
        let message = store
            .stand_in_messages(7, destination["id"].as_str().unwrap())
            .unwrap()
            .remove(0);
        assert_eq!(message["dispatchStatus"], "failed");
        assert_eq!(
            message["dispatchFailureCount"],
            LocalTaskStore::STAND_IN_DISPATCH_FAILURE_LIMIT
        );
    }

    #[test]
    fn batch_merge_and_undo_are_atomic_preserve_effects_and_isolate_owners() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let source = json!({"id":"group","profile":"owner","kind":"group"});
        let work = store
            .ingest_stand_in_message(
                7,
                "review",
                &source,
                &json!({"id":"one","text":"First"}),
                None,
            )
            .unwrap();
        let id = work["id"].as_str().unwrap();
        store
            .ingest_stand_in_message(
                7,
                "review",
                &source,
                &json!({"id":"two","text":"Second"}),
                Some(id),
            )
            .unwrap();
        let target = store
            .ingest_stand_in_message(
                7,
                "review",
                &source,
                &json!({"id":"three","text":"Target"}),
                None,
            )
            .unwrap();
        let target_id = target["id"].as_str().unwrap();
        let ids: Vec<String> = store
            .stand_in_messages(7, id)
            .unwrap()
            .iter()
            .map(|message| message["recordId"].as_str().unwrap().to_owned())
            .collect();
        store
            .update_stand_in_dispatch(7, id, &ids, "sent", None)
            .unwrap();
        let mut invalid = ids.clone();
        invalid.push("missing".into());
        assert!(store
            .organize_stand_in_messages(7, id, &invalid, Some(target_id))
            .is_err());
        assert_eq!(store.stand_in_messages(7, id).unwrap().len(), 2);
        assert!(store
            .organize_stand_in_messages(8, id, &ids, Some(target_id))
            .is_err());
        let merged = store
            .organize_stand_in_messages(7, id, &ids, Some(target_id))
            .unwrap();
        assert_eq!(merged["messageCount"], 3);
        assert_eq!(store.stand_in_messages(7, id).unwrap().len(), 0);
        store
            .organize_stand_in_messages(7, target_id, &ids, Some(id))
            .unwrap();
        let restored = store.stand_in_messages(7, id).unwrap();
        assert_eq!(restored.len(), 2);
        assert!(restored
            .iter()
            .all(|message| message["dispatchStatus"] == "sent" && message["originalWorkId"] == id));
        assert_eq!(store.stand_in_messages(7, target_id).unwrap().len(), 1);
        assert_eq!(store.list_stand_in_work(7, None).unwrap().len(), 2);
    }
}
