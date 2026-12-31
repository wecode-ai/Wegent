//! Logical conversations retain native history independently of their active thread.
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::response::RuntimeTaskLink;

pub(crate) const PENDING_ISSUE_START: &str = "pendingIssueStartCommand";
pub(crate) const SESSIONS_KEY: &str = "conversationSessions";
pub(crate) const SEGMENT_NATIVE_HOME: &str = "conversationSegmentNativeHome";
pub(crate) const HISTORY_PRUNED_THROUGH: &str = "conversationHistoryPrunedThrough";
pub(crate) const ROLLOUT_OBSERVATION: &str = "conversationRolloutObservation";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationSession {
    pub thread_id: String,
    pub started_at: i64,
    pub closed_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout_measurement_pending: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_home: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retired_at: Option<i64>,
}

pub(crate) fn has_rollout_boundary(link: &RuntimeTaskLink) -> bool {
    link.thread_id
        .as_deref()
        .is_some_and(|thread| link.runtime_handle[ROLLOUT_OBSERVATION]["threadId"] == thread)
}

pub(crate) fn is_identity_origin(origin: &serde_json::Value) -> bool {
    matches!(
        origin["type"].as_str(),
        Some("stand_in_identity" | "stand_in_coordinator")
    ) || is_stand_in_issue_origin(origin)
}

pub(crate) fn is_identity_conversation(link: &RuntimeTaskLink) -> bool {
    link.runtime == "codex" && !link.ephemeral && is_identity_origin(&link.runtime_handle["origin"])
}

pub(crate) fn is_stand_in_issue_origin(origin: &serde_json::Value) -> bool {
    origin["type"] == "issue_dispatch" && origin["initiatedBy"] == "stand_in"
}

pub(crate) fn stored_sessions(
    link: &RuntimeTaskLink,
) -> Result<Vec<ConversationSession>, serde_json::Error> {
    link.runtime_handle
        .get(SESSIONS_KEY)
        .map(Deserialize::deserialize)
        .transpose()
        .map(Option::unwrap_or_default)
}

pub(crate) fn closed_sessions(
    link: &RuntimeTaskLink,
) -> Result<Vec<ConversationSession>, serde_json::Error> {
    let mut sessions = stored_sessions(link)?;
    sessions.retain(|session| session.retired_at.is_none());
    Ok(sessions)
}

pub(crate) fn first_closed_session(link: &RuntimeTaskLink) -> Option<ConversationSession> {
    let first = link.runtime_handle.get(SESSIONS_KEY)?.as_array()?.first()?;
    Deserialize::deserialize(first).ok()
}

/// Hide a closed segment before asking Codex to reclaim it. Keeping the minimal
/// reference until deletion is acknowledged makes crashes and retries safe.
pub(crate) fn retire_closed_session(
    link: &mut RuntimeTaskLink,
    thread: &str,
    closed_at: i64,
    now: i64,
) -> bool {
    if !is_identity_conversation(link) || link.thread_id.as_deref() == Some(thread) {
        return false;
    }
    let Some(session) = first_closed_session(link)
        .filter(|session| session.thread_id == thread && session.closed_at == closed_at)
    else {
        return false;
    };
    if session.retired_at.is_none() {
        link.runtime_handle[SESSIONS_KEY][0]["retiredAt"] = json!(now);
        link.runtime_handle[HISTORY_PRUNED_THROUGH] = json!(closed_at);
        require_cloud_history_snapshot(link);
        if let Some(presentations) = link.runtime_handle["userMessagePresentations"].as_array_mut()
        {
            presentations.retain(|presentation| presentation["sessionThreadId"] != thread);
        }
    }
    true
}

pub(crate) fn acknowledge_retired_session(link: &mut RuntimeTaskLink, thread: &str) {
    if link.thread_id.as_deref() != Some(thread)
        && first_closed_session(link)
            .is_some_and(|session| session.thread_id == thread && session.retired_at.is_some())
    {
        if let Some(sessions) = link.runtime_handle[SESSIONS_KEY].as_array_mut() {
            sessions.remove(0);
        }
    }
}

pub(crate) fn is_closed_thread(link: &RuntimeTaskLink, thread: &str) -> bool {
    closed_sessions(link)
        .is_ok_and(|sessions| sessions.iter().any(|session| session.thread_id == thread))
}

/// Called only for a native thread admitted by the ordinary Runtime execution path.
pub(crate) fn bind_thread(
    link: &mut RuntimeTaskLink,
    thread: &str,
    now: i64,
    measured_bytes: Option<u64>,
) -> bool {
    if thread.is_empty() || link.thread_id.as_deref() == Some(thread) {
        return true;
    }
    if is_identity_conversation(link) {
        let Ok(mut sessions) = stored_sessions(link) else {
            return false;
        };
        if sessions.iter().any(|session| session.thread_id == thread) {
            return false;
        }
        if let Some(previous) = link.thread_id.as_ref() {
            if link.goal_status.as_deref() == Some("active")
                || link
                    .interaction_status
                    .as_deref()
                    .is_some_and(|value| !value.is_empty())
            {
                return false;
            }
            let previous_boundary = sessions
                .last()
                .map(|session| session.closed_at)
                .or_else(|| link.runtime_handle[HISTORY_PRUNED_THROUGH].as_i64());
            let started_at = previous_boundary.unwrap_or_else(|| link.created_at.min(now));
            // Keep synchronization watermarks ordered across device clock adjustments.
            let closed_at = previous_boundary.map_or(now, |at| now.max(at.saturating_add(1)));
            let observed = &link.runtime_handle[ROLLOUT_OBSERVATION];
            let rollout_bytes = measured_bytes.or_else(|| {
                (observed["threadId"] == previous.as_str())
                    .then(|| observed["bytes"].as_u64())
                    .flatten()
            });
            sessions.push(ConversationSession {
                thread_id: previous.clone(),
                started_at,
                closed_at,
                rollout_bytes,
                rollout_measurement_pending: Some(true),
                native_home: link.runtime_handle[SEGMENT_NATIVE_HOME]
                    .as_str()
                    .map(str::to_owned),
                retired_at: None,
            });
            link.runtime_handle[SESSIONS_KEY] = json!(sessions);
            require_cloud_history_snapshot(link);
            if let Some(handle) = link.runtime_handle.as_object_mut() {
                handle.remove("threadPath");
                handle.remove(ROLLOUT_OBSERVATION);
                handle.remove(SEGMENT_NATIVE_HOME);
                handle.remove("lastTurnId");
            }
            if let Some(state) = link.execution_state.as_mut() {
                state.latest_turn_id = None;
                state.turn_id = None;
                state.request_turn_id = None;
            }
        }
    }
    link.thread_id = Some(thread.to_owned());
    true
}

fn require_cloud_history_snapshot(link: &mut RuntimeTaskLink) {
    if let Some(cloud) = link.runtime_handle["cloudTranscript"].as_object_mut() {
        cloud.insert("requiresSnapshot".to_owned(), json!(true));
    }
}

pub(crate) fn thread_ids(link: &RuntimeTaskLink) -> Result<Vec<String>, serde_json::Error> {
    let mut ids: Vec<_> = closed_sessions(link)?
        .into_iter()
        .map(|session| session.thread_id)
        .collect();
    if let Some(thread) = &link.thread_id {
        ids.push(thread.clone());
    }
    Ok(ids)
}

/// Old history must never borrow the active execution's state or buffered messages.
pub(crate) fn history_link(link: &RuntimeTaskLink, thread: &str) -> RuntimeTaskLink {
    let home = stored_sessions(link).ok().and_then(|sessions| {
        sessions
            .into_iter()
            .find(|session| session.thread_id == thread)?
            .native_home
    });
    history_link_for_home(link, thread, home.as_deref())
}

pub(crate) fn history_link_for_home(
    link: &RuntimeTaskLink,
    thread: &str,
    home: Option<&str>,
) -> RuntimeTaskLink {
    let mut historical = link.clone();
    historical.thread_id = Some(thread.into());
    historical.running = false;
    historical.execution_state = None;
    historical.interaction_status = None;
    super::runtime_handle_messages::clear_completed_transcript_messages(
        &mut historical.runtime_handle,
    );
    if let Some(handle) = historical.runtime_handle.as_object_mut() {
        handle.remove(SEGMENT_NATIVE_HOME);
        if let Some(home) = home {
            handle.insert(SEGMENT_NATIVE_HOME.into(), json!(home));
        }
        for key in [
            "lastTurnId",
            "threadPath",
            "queuePosition",
            "cloudTranscript",
            "transcriptSnapshotMessages",
            "transcriptSnapshotPagination",
            "providerHistoryThreadId",
            "completedTranscriptAssistantTail",
            "completedTranscriptAssistantTailMessageId",
            "completedTranscriptAssistantTailIsLatest",
        ] {
            handle.remove(key);
        }
    }
    historical
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::store::RuntimeWorkStore;

    fn conversation() -> RuntimeTaskLink {
        RuntimeTaskLink {
            local_task_id: "stand-in-chat-7-primary".into(),
            thread_id: Some("first".into()),
            created_at: 100,
            runtime_handle: json!({"origin":{"type":"stand_in_identity","userId":7},"userMessagePresentations":[{"id":"original"}]}),
            ..Default::default()
        }
    }

    #[test]
    fn conversation_sessions_preserve_identity_and_native_history_across_restart() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("runtime.json");
        let store = RuntimeWorkStore::new(path.clone());
        let mut link = conversation();
        link.runtime_handle[ROLLOUT_OBSERVATION] = json!({"threadId":"first","bytes":400});
        link.runtime_handle[SEGMENT_NATIVE_HOME] = json!("/managed/agents/first");
        assert!(bind_thread(&mut link, "second", 200, None));
        assert!(link.runtime_handle.get(ROLLOUT_OBSERVATION).is_none());
        assert!(bind_thread(&mut link, "second", 250, None));
        assert!(bind_thread(&mut link, "third", 300, None));
        assert!(!bind_thread(&mut link, "first", 400, None));
        store.upsert_task(link.clone());
        let restored = RuntimeWorkStore::new(path)
            .get_task(&link.local_task_id)
            .unwrap();
        assert_eq!(thread_ids(&restored).unwrap(), ["first", "second", "third"]);
        assert_eq!(restored.thread_id.as_deref(), Some("third"));
        assert_eq!(
            restored.runtime_handle["userMessagePresentations"],
            link.runtime_handle["userMessagePresentations"]
        );
        assert_eq!(closed_sessions(&restored).unwrap()[0].started_at, 100);
        assert_eq!(
            closed_sessions(&restored).unwrap()[0].rollout_bytes,
            Some(400)
        );
        assert_eq!(closed_sessions(&restored).unwrap()[1].rollout_bytes, None);
        assert_eq!(
            history_link(&restored, "first").runtime_handle[SEGMENT_NATIVE_HOME],
            "/managed/agents/first"
        );
        assert_eq!(closed_sessions(&restored).unwrap()[1].started_at, 200);
    }

    #[test]
    fn closed_catalog_threads_follow_rotations_and_rebuild_on_both_storage_backends() {
        for sqlite in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let index = root.path().join("runtime.json");
            let db = root.path().join("runtime.sqlite");
            let open = || RuntimeWorkStore::open_device(index.clone(), &db, sqlite);
            let store = open();
            let first = conversation();
            store.upsert_task(first.clone());
            assert_eq!(
                store
                    .loaded_public_catalog_thread("first", RuntimeTaskLink::indexed_overview)
                    .unwrap()
                    .unwrap()
                    .local_task_id,
                first.local_task_id
            );
            store
                .update_task_thread(&first.local_task_id, |task| {
                    assert!(bind_thread(task, "second", 200, None));
                })
                .unwrap();
            assert!(store
                .loaded_public_catalog_thread("first", RuntimeTaskLink::indexed_overview)
                .is_none());
            let mut duplicate = conversation();
            duplicate.local_task_id = "other-catalog-owner".into();
            assert!(bind_thread(&mut duplicate, "third", 300, None));
            store.upsert_task(duplicate.clone());
            drop(store);

            let reopened = open();
            assert!(reopened
                .loaded_public_catalog_thread("first", RuntimeTaskLink::indexed_overview)
                .is_none());
            assert!(reopened
                .loaded_public_catalog_thread("third", RuntimeTaskLink::indexed_overview)
                .unwrap()
                .is_some());
            reopened.delete_task(&first.local_task_id).unwrap();
            assert!(reopened
                .loaded_public_catalog_thread("first", RuntimeTaskLink::indexed_overview)
                .is_none());
            reopened.delete_task(&duplicate.local_task_id).unwrap();
            assert!(reopened
                .loaded_public_catalog_thread("first", RuntimeTaskLink::indexed_overview)
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn retired_session_stays_hidden_until_native_delete_is_acknowledged() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("runtime.json");
        let store = RuntimeWorkStore::new(path.clone());
        let mut link = conversation();
        assert!(bind_thread(&mut link, "second", 200, None));
        assert!(!retire_closed_session(&mut link, "second", 200, 300));
        assert!(!retire_closed_session(&mut link, "first", 199, 300));
        assert!(retire_closed_session(&mut link, "first", 200, 300));
        assert!(!bind_thread(&mut link, "first", 310, None));
        store.upsert_task(link);
        let mut restored = RuntimeWorkStore::new(path)
            .get_task("stand-in-chat-7-primary")
            .unwrap();
        assert_eq!(thread_ids(&restored).unwrap(), ["second"]);
        assert_eq!(stored_sessions(&restored).unwrap()[0].retired_at, Some(300));
        acknowledge_retired_session(&mut restored, "first");
        assert!(stored_sessions(&restored).unwrap().is_empty());
        assert!(bind_thread(&mut restored, "third", 199, None));
        let sessions = closed_sessions(&restored).unwrap();
        assert_eq!(sessions[0].started_at, 200);
        assert_eq!(sessions[0].closed_at, 201);
    }

    #[test]
    fn conversation_sessions_do_not_move_pending_approvals_or_modify_ordinary_tasks() {
        let mut link = conversation();
        link.interaction_status = Some("waitingForUserInput".into());
        let before = serde_json::to_value(&link).unwrap();
        assert!(!bind_thread(&mut link, "second", 200, None));
        assert_eq!(serde_json::to_value(&link).unwrap(), before);
        link.interaction_status = None;
        link.goal_status = Some("active".into());
        let before = serde_json::to_value(&link).unwrap();
        assert!(!bind_thread(&mut link, "second", 200, None));
        assert_eq!(serde_json::to_value(&link).unwrap(), before);
        let mut ordinary = RuntimeTaskLink {
            thread_id: Some("first".into()),
            ..Default::default()
        };
        assert!(bind_thread(&mut ordinary, "second", 200, None));
        assert!(closed_sessions(&ordinary).unwrap().is_empty());
    }

    #[test]
    fn conversation_sessions_keep_logical_creation_time_on_native_refresh() {
        let projected = RuntimeTaskLink::from_thread_metadata(
            &json!({"id":"second", "createdAt":500, "status":{"type":"idle"}}),
            Some(conversation()),
            String::new(),
            false,
        );
        assert_eq!(projected.created_at, 100);
    }

    #[test]
    fn conversation_sessions_read_old_history_without_active_execution_overlays() {
        let mut link = conversation();
        link.running = true;
        link.interaction_status = Some("waitingForUserInput".into());
        link.runtime_handle["lastTurnId"] = json!("new-turn");
        link.runtime_handle["cloudTranscript"] = json!({"messages":[{"content":"current only"}]});
        let historical = history_link(&link, "old-thread");
        assert_eq!(historical.local_task_id, link.local_task_id);
        assert!(!historical.running);
        assert!(historical.interaction_status.is_none());
        assert!(historical.runtime_handle.get("lastTurnId").is_none());
        assert!(historical.runtime_handle.get("cloudTranscript").is_none());
        assert_eq!(link.runtime_handle["lastTurnId"], "new-turn");
    }
}
