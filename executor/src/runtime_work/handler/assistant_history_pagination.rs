//! Bounded external-message pages continue through the existing transcript cursor contract.
use super::*;
const PREFIX: &str = "assistant-history:";
impl RuntimeWorkRpcHandler {
    pub(super) fn assistant_history_overlay(
        &self,
        link: &RuntimeTaskLink,
        thread: &str,
        anchors: &[&str],
        position: Option<&Value>,
        native_before: Option<&str>,
        native_after: Option<&str>,
    ) -> Result<(Vec<Value>, Option<String>), AppIpcError> {
        let user = link.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(|| {
                AppIpcError::new("permission_denied", "Assistant history has no owner")
            })?;
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::stand_in::settings_error)?;
        let (mut messages, next) = store
            .assistant_history_page(
                user,
                &link.local_task_id,
                thread,
                anchors,
                position.and_then(|value| value.get("position")),
            )
            .map_err(super::stand_in::settings_error)?;
        let boundary = messages
            .first()
            .and_then(|message| message["clientMessageId"].as_str())
            .map(str::to_owned);
        // One overlapping item witnesses page order without copying native history into the cursor.
        if let Some(client) = position.and_then(|value| value["boundary"].as_str()) {
            if let Some(message) = store
                .assistant_history_message(user, &link.local_task_id, thread, client)
                .map_err(super::stand_in::settings_error)?
            {
                messages.push(message);
            }
        }
        let cursor = next.map(|next| format!("{PREFIX}{}", json!({"task":link.local_task_id,"thread":thread,"anchors":anchors,"position":next,"before":native_before,"after":native_after,"boundary":boundary})));
        Ok((messages, cursor))
    }
    pub(super) fn assistant_history_continuation(
        &self,
        link: &RuntimeTaskLink,
        thread: Option<&str>,
        cursor: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        let Some(raw) = cursor.strip_prefix(PREFIX) else {
            return Ok(None);
        };
        let invalid = || {
            AppIpcError::new(
                "history_cursor_invalid",
                "Assistant history cursor does not match this session",
            )
        };
        if raw.len() > 128 * 1024 {
            return Err(invalid());
        }
        let value: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
        if !super::super::conversation_sessions::is_identity_conversation(link)
            || value["task"] != link.local_task_id
            || value["thread"].as_str() != thread
        {
            return Err(invalid());
        }
        let thread = thread.ok_or_else(invalid)?;
        let raw_anchors = value["anchors"]
            .as_array()
            .filter(|anchors| anchors.len() <= 1000)
            .ok_or_else(invalid)?;
        let anchors = raw_anchors
            .iter()
            .map(|anchor| anchor.as_str().ok_or_else(invalid))
            .collect::<Result<Vec<_>, _>>()?;
        let before = value["before"].as_str();
        let after = value["after"].as_str();
        let (messages, next) =
            self.assistant_history_overlay(link, thread, &anchors, Some(&value), before, after)?;
        let turns = anchors
            .iter()
            .filter(|anchor| **anchor != "assistant-head")
            .map(|anchor| json!({"id":anchor,"items":[],"orderOnly":true}))
            .collect::<Vec<_>>();
        let mut response = transcript_response(TranscriptResponseInput {
            local_task_id: link.local_task_id.clone(),
            workspace_path: link.workspace_path.clone(),
            runtime: link.runtime.clone(),
            messages: Vec::new(),
            canonical_turns: Some(turns.clone()),
            context_usage: None,
            running: link.running,
            pagination: TranscriptPagination::Opaque {
                before_cursor: next.or_else(|| before.map(str::to_owned)),
                after_cursor: after.map(str::to_owned),
            },
            full_content: false,
            conversation_context_only: false,
            turn_item_source: TranscriptTurnItemSource::CachedMessages,
            turn_navigation: Vec::new(),
        });
        response["threadId"] = json!(thread);
        response["runtimeTurns"] = json!(
            super::transcript_overlays::runtime_transcript_overlay_turns(link, &turns, &messages)
        );
        Ok(Some(response))
    }
}
