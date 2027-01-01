use super::*;
use serde_json::json;
use sha2::{Digest, Sha256};

fn current(index: &RuntimeWorkIndex, identity: &str) -> String {
    index
        .identity_conversations
        .get(identity)
        .cloned()
        .unwrap_or_else(|| identity.to_owned())
}

fn next(identity: &str, previous: &str) -> String {
    format!(
        "{identity}-session-{:x}",
        Sha256::digest(previous.as_bytes())
    )
}

pub(crate) fn is_rotated_identity_task_id(task: &str, identity: &str) -> bool {
    task.strip_prefix(identity)
        .and_then(|rest| rest.strip_prefix("-session-"))
        .is_some_and(|hex| {
            hex.len() == 64
                && hex
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
}

fn verified_stand_in_identity(id: &str, task: &RuntimeTaskLink) -> Option<String> {
    let origin = &task.runtime_handle["origin"];
    if origin["type"] != "stand_in_identity" {
        return None;
    }
    let user = origin["userId"].as_i64().filter(|user| *user >= 0)?;
    if task.runtime_handle["executionRequest"]["user_id"].as_i64() != Some(user) {
        return None;
    }
    let canonical =
        crate::runtime_work::handler::stand_in_conversations::scoped_conversation_task_id(
            user,
            origin["standInId"].as_str(),
            &origin["conversationScope"],
        )
        .ok()?;
    if id == canonical {
        return Some(canonical);
    }
    if origin["runtimeTaskId"].as_str() == Some(id)
        && origin["conversationIdentityTaskId"].as_str() == Some(canonical.as_str())
        && is_rotated_identity_task_id(id, &canonical)
    {
        return Some(canonical);
    }
    None
}

fn advance_identity_chain(
    identity: &str,
    start: &str,
    instances: &BTreeSet<String>,
    deleted: &HashMap<String, i64>,
    visited: &mut BTreeSet<String>,
) -> Option<String> {
    let max_steps = instances.len() + deleted.len() + 1;
    let mut cursor = start.to_owned();
    for _ in 0..max_steps {
        let candidate = next(identity, &cursor);
        if instances.contains(&candidate) || deleted.contains_key(&candidate) {
            if !visited.insert(candidate.clone()) {
                return None;
            }
            cursor = candidate;
        } else {
            return Some(cursor);
        }
    }
    Some(cursor)
}

fn identity_tail_rank<'a>(index: &RuntimeWorkIndex, tail: &'a str) -> (bool, i64, i64, &'a str) {
    if let Some(task) = index.tasks.get(tail) {
        (
            task.runtime_handle["standInIdentityHistorical"] != true,
            task.created_at,
            task.updated_at,
            tail,
        )
    } else {
        let deleted_at = index
            .deleted_archived_task_ids
            .get(tail)
            .copied()
            .unwrap_or_default();
        (true, deleted_at, deleted_at, tail)
    }
}

impl RuntimeWorkIndex {
    fn rotate_identity_conversation(&mut self, identity: &str, previous: &str, target: &str) {
        self.tasks.update(previous, |task| {
            let before = MetadataSnapshot::capture(task);
            task.runtime_handle["standInIdentityHistorical"] = json!(true);
            before.advance(task);
        });
        self.identity_conversations
            .insert(identity.into(), target.into());
        self.identity_conversation_instances
            .insert(target.into(), identity.into());
    }

    pub(super) fn rotate_archived_identity(&mut self, id: &str) -> io::Result<()> {
        let Some(task) = self.tasks.get(id).filter(|task| task.status == "archived") else {
            return Ok(());
        };
        let origin = &task.runtime_handle["origin"];
        if origin["type"] != "stand_in_identity" {
            return Ok(());
        }
        let user = origin["userId"]
            .as_i64()
            .ok_or_else(|| io::Error::other("Missing Stand-in conversation owner"))?;
        let identity =
            crate::runtime_work::handler::stand_in_conversations::scoped_conversation_task_id(
                user,
                origin["standInId"].as_str(),
                &origin["conversationScope"],
            )
            .map_err(|error| io::Error::other(error.message))?;
        // Deleting an older instance must not rotate its successor.
        if current(self, &identity) != id {
            return Ok(());
        }
        if id != identity && self.identity_conversation_instances.get(id) != Some(&identity) {
            return Err(io::Error::other("Stand-in conversation identity changed"));
        }
        self.rotate_identity_conversation(&identity, id, &next(&identity, id));
        Ok(())
    }

    /// Recover rotated identity mappings and historical markers if an older runtime rewrote `index.json`.
    pub(super) fn reconstruct_missing_identity_conversations(&mut self) {
        let mut rotated_by_identity = BTreeMap::<String, BTreeSet<String>>::new();
        let mut verified_by_identity = BTreeMap::<String, BTreeSet<String>>::new();
        for (id, task) in self.tasks.iter() {
            let Some(identity) = verified_stand_in_identity(id, task) else {
                continue;
            };
            verified_by_identity
                .entry(identity.clone())
                .or_default()
                .insert(id.clone());
            let rotated = rotated_by_identity.entry(identity.clone()).or_default();
            if id != &identity {
                rotated.insert(id.clone());
                self.identity_conversation_instances
                    .entry(id.clone())
                    .or_insert_with(|| identity.clone());
            }
        }
        for (identity, instances) in rotated_by_identity {
            if !self.identity_conversations.contains_key(&identity) {
                let mut visited = BTreeSet::new();
                let mut latest = advance_identity_chain(
                    &identity,
                    &identity,
                    &instances,
                    &self.deleted_archived_task_ids,
                    &mut visited,
                )
                .unwrap_or_else(|| identity.clone());
                // If an intermediate deleted tombstone expired, recover disconnected verified
                // rotated instances by advancing each unvisited branch to its tail.
                if instances.iter().any(|id| !visited.contains(id)) {
                    let mut tails = BTreeSet::new();
                    if latest != identity {
                        tails.insert(latest.clone());
                    }
                    for id in &instances {
                        if !visited.insert(id.clone()) {
                            continue;
                        }
                        if let Some(tail) = advance_identity_chain(
                            &identity,
                            id,
                            &instances,
                            &self.deleted_archived_task_ids,
                            &mut visited,
                        ) {
                            tails.insert(tail);
                        }
                    }
                    if let Some(best) = tails
                        .iter()
                        .max_by(|left, right| {
                            identity_tail_rank(self, left).cmp(&identity_tail_rank(self, right))
                        })
                        .cloned()
                    {
                        latest = best;
                    }
                }
                if latest != identity {
                    self.identity_conversations.insert(identity.clone(), latest);
                }
            }
            let active = current(self, &identity);
            if active == identity {
                continue;
            }
            if let Some(tasks) = verified_by_identity.get(&identity) {
                for task_id in tasks {
                    if task_id == &active {
                        continue;
                    }
                    self.tasks.update(task_id, |task| {
                        if task.runtime_handle["standInIdentityHistorical"] != true {
                            let before = MetadataSnapshot::capture(task);
                            task.runtime_handle["standInIdentityHistorical"] = json!(true);
                            before.advance(task);
                        }
                    });
                }
            }
        }
    }
}

fn open_target(index: &RuntimeWorkIndex, identity: &str) -> String {
    let task = current(index, identity);
    if index.tasks.get(&task).is_some_and(|link| {
        link.status == "archived" && link.runtime_handle["origin"]["type"] == "stand_in_identity"
    }) || index.has_current_tombstone(&task, current_time_ms())
    {
        return next(identity, &task);
    }
    task
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn current_identity_conversation(&self, identity: &str) -> String {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .map(|index| current(&index, identity))
            .unwrap_or_else(|_| identity.to_owned())
    }
    pub(in crate::runtime_work) fn identity_conversation_target(&self, identity: &str) -> String {
        self.refresh_index_from_disk_if_changed();
        self.index
            .lock()
            .map(|index| open_target(&index, identity))
            .unwrap_or_else(|_| identity.to_owned())
    }

    pub(in crate::runtime_work) fn identity_conversation_matches(
        &self,
        identity: &str,
        task: &str,
    ) -> bool {
        if identity == task {
            return true;
        }
        self.refresh_index_from_disk_if_changed();
        self.identity_conversation_matches_loaded(identity, task)
    }

    pub(in crate::runtime_work) fn identity_conversation_matches_loaded(
        &self,
        identity: &str,
        task: &str,
    ) -> bool {
        if identity == task {
            return true;
        }
        self.index.lock().is_ok_and(|index| {
            index
                .identity_conversation_instances
                .get(task)
                .is_some_and(|base| base == identity)
        })
    }

    /// Reserve a distinct task before its first turn, preserving the previous task and its bindings.
    #[cfg(test)]
    pub(in crate::runtime_work) fn reserve_identity_conversation(
        &self,
        identity: &str,
    ) -> io::Result<String> {
        self.reserve_identity_conversation_matching(identity, None)
    }

    pub(in crate::runtime_work) fn reserve_identity_conversation_matching(
        &self,
        identity: &str,
        expected: Option<&str>,
    ) -> io::Result<String> {
        self.reserve_identity_target(identity, expected, None)
    }

    pub(in crate::runtime_work) fn next_identity_conversation(
        &self,
        identity: &str,
        previous: &str,
    ) -> String {
        next(identity, previous)
    }

    pub(in crate::runtime_work) fn reserve_replacement_identity_conversation(
        &self,
        identity: &str,
        previous: &str,
        target: &str,
    ) -> io::Result<String> {
        self.reserve_identity_target(identity, Some(target), Some(previous))
    }

    fn reserve_identity_target(
        &self,
        identity: &str,
        expected: Option<&str>,
        replacement_for: Option<&str>,
    ) -> io::Result<String> {
        let choose_target = |index: &RuntimeWorkIndex| -> io::Result<String> {
            let Some(previous) = replacement_for else {
                return Ok(open_target(index, identity));
            };
            let target = next(identity, previous);
            if current(index, identity) != previous
                || index.tasks.contains_key(&target)
                || index.has_current_tombstone(&target, current_time_ms())
            {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Assistant conversation changed",
                ));
            }
            Ok(target)
        };
        let check = |target: &str| {
            if expected.is_some_and(|expected| expected != target) {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Assistant conversation changed",
                ));
            }
            Ok(())
        };
        self.refresh_index_from_disk_if_changed();
        {
            let index = self
                .index
                .lock()
                .map_err(|_| io::Error::other("Runtime index lock is poisoned"))?;
            let target = choose_target(&index)?;
            check(&target)?;
            if target == current(&index, identity) {
                return Ok(target);
            }
        }
        let mut target = String::new();
        self.change_index(
            |index| {
                let previous = current(index, identity);
                vec![next(identity, &previous), previous]
            },
            |index| {
                target = choose_target(index)?;
                check(&target)?;
                let previous = current(index, identity);
                if target == previous {
                    return Ok(false);
                }
                index.rotate_identity_conversation(identity, &previous, &target);
                Ok(true)
            },
        )?;
        Ok(target)
    }

    pub(in crate::runtime_work) fn release_uncreated_identity_conversation(
        &self,
        identity: &str,
        previous: &str,
        target: &str,
    ) -> io::Result<()> {
        if previous == target {
            return Ok(());
        }
        self.change_index(
            |_| vec![previous.to_owned(), target.to_owned()],
            |index| {
                // A failed first turn can arrive after deletion has committed
                // the very same reservation. Never revive the deleted owner.
                if current(index, identity) != target
                    || index.tasks.contains_key(target)
                    || !index.tasks.contains_key(previous)
                    || index.has_current_tombstone(previous, current_time_ms())
                {
                    return Ok(false);
                }
                if previous == identity {
                    index.identity_conversations.remove(identity);
                } else {
                    index
                        .identity_conversations
                        .insert(identity.into(), previous.into());
                }
                index.identity_conversation_instances.remove(target);
                index.tasks.update(previous, |task| {
                    let before = MetadataSnapshot::capture(task);
                    if let Some(handle) = task.runtime_handle.as_object_mut() {
                        handle.remove("standInIdentityHistorical");
                    }
                    before.advance(task);
                });
                Ok(true)
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmed_tool_switch_preserves_the_original_task_and_can_release_failed_creation() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("index.json"));
        let original = "stand-in-chat-7-primary";
        store.upsert_task(RuntimeTaskLink {
            local_task_id: original.into(),
            thread_id: Some("original-thread".into()),
            runtime: "codex".into(),
            runtime_handle: json!({"origin":{"type":"stand_in_identity","userId":7}}),
            ..Default::default()
        });
        let target = store.next_identity_conversation(original, original);
        store
            .reserve_replacement_identity_conversation(original, original, &target)
            .unwrap();
        assert_eq!(store.identity_conversation_target(original), target);
        let previous = store.get_task(original).unwrap();
        assert_eq!(previous.thread_id.as_deref(), Some("original-thread"));
        assert_eq!(previous.runtime_handle["standInIdentityHistorical"], true);
        assert_eq!(
            store
                .reserve_replacement_identity_conversation(original, original, &target)
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        store
            .release_uncreated_identity_conversation(original, original, &target)
            .unwrap();
        assert_eq!(store.identity_conversation_target(original), original);
        assert!(
            store.get_task(original).unwrap().runtime_handle["standInIdentityHistorical"].is_null()
        );
    }

    #[test]
    fn archived_identity_keeps_its_task_and_new_identity_survives_restore() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let identity = "stand-in-chat-7-primary";
        let store = RuntimeWorkStore::new(path.clone());
        store.upsert_task(RuntimeTaskLink {
            local_task_id: identity.into(),
            thread_id: Some("original-thread".into()),
            status: "archived".into(),
            runtime_handle: json!({"origin":{"type":"stand_in_identity","userId":7}}),
            ..Default::default()
        });
        let target = store.identity_conversation_target(identity);
        let mut restoring = store.get_task(identity).unwrap();
        assert_ne!(target, identity);
        assert!(!store.identity_conversation_matches(identity, &target));
        assert_eq!(
            store
                .reserve_identity_conversation_matching(identity, Some(identity))
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        assert_eq!(store.current_identity_conversation(identity), identity);
        assert_eq!(
            store
                .reserve_identity_conversation_matching(identity, Some(&target))
                .unwrap(),
            target
        );
        store
            .release_uncreated_identity_conversation(identity, identity, &target)
            .unwrap();
        assert_eq!(store.current_identity_conversation(identity), identity);
        assert!(!store.identity_conversation_matches(identity, &target));
        assert_ne!(
            store.get_task(identity).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        assert_eq!(
            store.reserve_identity_conversation(identity).unwrap(),
            target
        );
        assert_eq!(
            store.reserve_identity_conversation(identity).unwrap(),
            target
        );
        let reopened = RuntimeWorkStore::new(path);
        assert!(reopened.identity_conversation_matches(identity, &target));
        assert!(!reopened.identity_conversation_matches("stand-in-chat-8-primary", &target));
        assert_eq!(
            reopened.get_task(identity).unwrap().thread_id.as_deref(),
            Some("original-thread")
        );
        assert_eq!(
            reopened.get_task(identity).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        restoring.status = "active".into();
        reopened.upsert_task(restoring);
        assert_eq!(
            reopened.get_task(identity).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        assert_eq!(reopened.identity_conversation_target(identity), target);
        assert!(reopened.identity_conversation_matches(identity, identity));
    }

    #[test]
    fn recovers_rotated_identity_mappings_when_stripped_by_older_index_writer() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("index.json");
        let identity = "stand-in-chat-7-role-review";
        let store = RuntimeWorkStore::new(path.clone());
        let rotated = next(identity, identity);
        let forged = format!("{identity}-session-{}", "f".repeat(64));
        store.upsert_task(RuntimeTaskLink {
            local_task_id: identity.into(),
            thread_id: Some("original-thread".into()),
            status: "archived".into(),
            runtime_handle: json!({
                "origin": {
                    "type": "stand_in_identity",
                    "userId": 7,
                    "standInId": "review",
                    "runtimeTaskId": identity,
                    "conversationIdentityTaskId": identity
                },
                "executionRequest": {"user_id": 7}
            }),
            ..Default::default()
        });
        store.upsert_task(RuntimeTaskLink {
            local_task_id: rotated.clone(),
            thread_id: Some("rotated-thread".into()),
            status: "failed".into(),
            runtime_handle: json!({
                "origin": {
                    "type": "stand_in_identity",
                    "userId": 7,
                    "standInId": "review",
                    "runtimeTaskId": rotated,
                    "conversationIdentityTaskId": identity
                },
                "executionRequest": {"user_id": 7}
            }),
            ..Default::default()
        });
        store.upsert_task(RuntimeTaskLink {
            local_task_id: forged.clone(),
            thread_id: Some("forged-thread".into()),
            status: "active".into(),
            runtime_handle: json!({
                "origin": {
                    "type": "stand_in_identity",
                    "userId": 8,
                    "standInId": "review",
                    "runtimeTaskId": forged,
                    "conversationIdentityTaskId": identity
                },
                "executionRequest": {"user_id": 8}
            }),
            ..Default::default()
        });
        // Simulate an older executor rewriting index.json without the new identity maps
        // or the historical marker on the superseded task.
        let mut persisted: Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        persisted
            .as_object_mut()
            .unwrap()
            .remove("identity_conversations");
        persisted
            .as_object_mut()
            .unwrap()
            .remove("identity_conversation_instances");
        if let Some(handle) = persisted["tasks"][identity]["runtime_handle"].as_object_mut() {
            handle.remove("standInIdentityHistorical");
        }
        fs::write(&path, serde_json::to_vec(&persisted).unwrap()).unwrap();

        let reopened = RuntimeWorkStore::new(path);
        assert_eq!(reopened.current_identity_conversation(identity), rotated);
        assert_eq!(reopened.identity_conversation_target(identity), rotated);
        assert!(reopened.identity_conversation_matches(identity, &rotated));
        assert_eq!(
            reopened.get_task(identity).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        assert_ne!(
            reopened.get_task(&rotated).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        assert!(!reopened.identity_conversation_matches(identity, &forged));
        assert_ne!(
            reopened.get_task(&forged).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        assert!(!reopened.identity_conversation_matches("stand-in-chat-8-role-review", &rotated));

        // Verify disconnected chains recover when an intermediate deleted tombstone expired:
        // T0 (archived) -> T1 (restored/active, older created_at, newer updated_at) -> [T2 expired] -> T3 (archived, newest created_at).
        let second = next(identity, &rotated);
        let third = next(identity, &second);
        let disconnected_path = root.path().join("disconnected-index.json");
        let disconnected_store = RuntimeWorkStore::new(disconnected_path.clone());
        for (task_id, status, created_at, updated_at) in [
            (identity.to_owned(), "archived", 100, 100),
            (rotated.clone(), "active", 200, 500),
            (third.clone(), "archived", 300, 350),
        ] {
            disconnected_store.upsert_task(RuntimeTaskLink {
                local_task_id: task_id.clone(),
                status: status.into(),
                created_at,
                updated_at,
                runtime_handle: json!({
                    "origin": {
                        "type": "stand_in_identity",
                        "userId": 7,
                        "standInId": "review",
                        "runtimeTaskId": task_id,
                        "conversationIdentityTaskId": identity
                    },
                    "executionRequest": {"user_id": 7}
                }),
                ..Default::default()
            });
        }
        let mut persisted: Value =
            serde_json::from_str(&fs::read_to_string(&disconnected_path).unwrap()).unwrap();
        persisted
            .as_object_mut()
            .unwrap()
            .remove("identity_conversations");
        persisted
            .as_object_mut()
            .unwrap()
            .remove("identity_conversation_instances");
        fs::write(&disconnected_path, serde_json::to_vec(&persisted).unwrap()).unwrap();

        let recovered = RuntimeWorkStore::new(disconnected_path);
        assert_eq!(recovered.current_identity_conversation(identity), third);
        assert_eq!(
            recovered.identity_conversation_target(identity),
            next(identity, &third)
        );
        assert!(recovered.identity_conversation_matches(identity, &rotated));
        assert!(recovered.identity_conversation_matches(identity, &third));
        assert_eq!(
            recovered.get_task(identity).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        assert_eq!(
            recovered.get_task(&rotated).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
        assert_ne!(
            recovered.get_task(&third).unwrap().runtime_handle["standInIdentityHistorical"],
            true
        );
    }
}
