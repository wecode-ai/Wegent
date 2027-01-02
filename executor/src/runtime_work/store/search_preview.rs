use super::{current_time_ms, RuntimeTaskLink, RuntimeWorkStore};
use crate::runtime_work::{conversation_sessions, handler, runtime_handle_messages as history};

impl RuntimeWorkStore {
    /// Only consult the already-loaded, visible task behind a returned catalog hit.
    pub(in crate::runtime_work) fn search_preview(&self, hit: &RuntimeTaskLink) -> Option<String> {
        let index = self.index.lock().ok()?;
        let now = current_time_ms();
        let visible =
            |id: &str| index.public_catalog_identity(id) && !index.has_current_tombstone(id, now);
        let task = index.tasks.get(&hit.local_task_id)?;
        if !visible(&hit.local_task_id)
            || task.thread_id != hit.thread_id
            || task.thread_id.as_deref().is_some_and(|id| !visible(id))
            || task.runtime != hit.runtime
            || task.workspace_path != hit.workspace_path
            || task.ephemeral
            || task.has_platform_history()
            || conversation_sessions::is_identity_conversation(task)
            || (task.status == "archived") != (hit.status == "archived")
        {
            return None;
        }
        recent_preview(task)
    }
}

fn recent_preview(task: &RuntimeTaskLink) -> Option<String> {
    let handle = &task.runtime_handle;
    // Replacement metadata can grow independently of the bounded message window.
    // Omit optional context if checking visibility would require a history-sized read.
    if handle["supersededTranscriptTurnIds"]
        .as_array()
        .is_some_and(|ids| ids.len() > 64)
    {
        return None;
    }
    let superseded = handler::superseded_transcript_turn_ids(handle);
    let same_thread = |key: &str| {
        task.thread_id
            .as_deref()
            .is_some_and(|id| handle[key] == id)
    };
    let distinct = |text: &str| {
        let preview = handler::truncate_navigation_preview(text);
        (!preview.is_empty() && preview != task.title.trim()).then_some(preview)
    };
    let recent = |key: &str| {
        handle[key]
            .as_array()?
            .iter()
            .rev()
            .take(8)
            .find_map(|message| {
                if message["suppressedUserMessage"] == true
                    || (!superseded.is_empty()
                        && handler::transcript_message_turn_id(message)
                            .is_none_or(|id| superseded.contains(&id)))
                {
                    return None;
                }
                let content = message["content"]
                    .as_str()
                    .or_else(|| message["text"].as_str())?;
                let bounded =
                    content.get(..content.floor_char_boundary(1024.min(content.len())))?;
                match message["role"].as_str()? {
                    "user" if bounded.len() == content.len() => distinct(
                        crate::runtime_work::transcript::visible_user_request_content(bounded),
                    ),
                    "assistant" => distinct(bounded),
                    _ => None,
                }
            })
    };
    let tail = || {
        // Compacted tails carry no verifiable turn ID.
        if !superseded.is_empty() || !same_thread(history::PROVIDER_HISTORY_THREAD_ID) {
            return None;
        }
        distinct(handle[history::COMPLETED_TRANSCRIPT_ASSISTANT_TAIL].as_str()?)
    };
    if handle[history::COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST] == true {
        if let Some(preview) = tail() {
            return Some(preview);
        }
    }
    if same_thread("completedTranscriptThreadId") {
        if let Some(preview) = recent("completedTranscriptMessages") {
            return Some(preview);
        }
    }
    recent("messages")
        .or_else(|| {
            same_thread("transcriptSnapshotThreadId")
                .then(|| recent("transcriptSnapshotMessages"))
                .flatten()
        })
        .or_else(tail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn replacement_hides_retired_messages_and_unattributed_tails() {
        let mut task = RuntimeTaskLink::new_pending("one".into(), "/repo".into(), "Report".into());
        task.thread_id = Some("thread".into());
        task.runtime_handle = json!({
            "providerHistoryThreadId": "thread",
            "completedTranscriptAssistantTailIsLatest": true,
            "completedTranscriptAssistantTail": "discarded",
            "supersededTranscriptTurnIds": ["old"],
            "messages": [
                {"role":"user","turnId":"live","content":"visible"},
                {"role":"user","turn_id":"old","content":"discarded"},
                {"role":"assistant","subtaskId":"old","content":"discarded"}
            ]
        });
        assert_eq!(recent_preview(&task).as_deref(), Some("visible"));
        task.runtime_handle["supersededTranscriptTurnIds"] = json!(["old", "live"]);
        assert_eq!(recent_preview(&task), None);
    }

    #[test]
    fn preview_is_bounded_and_scoped_to_the_visible_thread() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("index.json"));
        let mut task = RuntimeTaskLink::new_pending("one".into(), "/repo".into(), "统计".into());
        task.thread_id = Some("active".into());
        task.runtime_handle = json!({
            "completedTranscriptThreadId":"other",
            "completedTranscriptMessages":[{"role":"assistant","content":"private"}],
            "messages":[
                {"role":"user","content":"核对库存"},
                {"role":"assistant","content":"统计"},
                {"role":"tool","content":"private"},
                {"role":"user","content":"private","suppressedUserMessage":true}
            ]
        });
        store.upsert_task(task.clone());
        assert_eq!(store.search_preview(&task).as_deref(), Some("核对库存"));
        task.thread_id = Some("other".into());
        assert_eq!(store.search_preview(&task), None);
        task.thread_id = Some("active".into());
        task.runtime_handle["messages"] = json!([{"role":"assistant","content":"量".repeat(400)}]);
        assert_eq!(recent_preview(&task).unwrap().chars().count(), 97);
    }
}
