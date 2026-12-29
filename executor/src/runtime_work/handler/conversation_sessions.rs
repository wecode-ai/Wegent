//! Session boundaries reuse Runtime history readers, native events and send admission.
use super::*;
use crate::runtime_work::conversation_sessions as sessions;
use crate::runtime_work::store::segment_retention::ClosedRolloutMeasurement;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};

pub(super) const AUTOMATIC_SEGMENT_FROM: &str = "automaticConversationSegmentFrom";
pub(super) const SEGMENT_CONTEXT: &str = "wework.conversation-segment";
const ROTATE_AT_BYTES: u64 = 16 * 1024 * 1024;

const CURSOR_PREFIX: &str = "wework-session:v1:";

#[cfg(test)]
#[path = "conversation_sessions_tests.rs"]
mod tests;

#[derive(Deserialize, Serialize)]
struct SessionCursor {
    task: String,
    thread: String,
    native: Option<String>,
    ascending: bool,
}

fn invalid_cursor() -> AppIpcError {
    AppIpcError::new(
        "history_cursor_invalid",
        "Session cursor does not belong to this conversation",
    )
}

fn encode_cursor(task: &str, thread: &str, native: Option<String>, ascending: bool) -> String {
    let cursor = SessionCursor {
        task: task.into(),
        thread: thread.into(),
        native,
        ascending,
    };
    format!(
        "{CURSOR_PREFIX}{}",
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor).unwrap())
    )
}

fn decode_cursor(cursor: &str) -> Result<Option<SessionCursor>, AppIpcError> {
    let Some(encoded) = cursor.strip_prefix(CURSOR_PREFIX) else {
        return Ok(None);
    };
    if encoded.len() > 16384 {
        return Err(invalid_cursor());
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| invalid_cursor())?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid_cursor())
}

impl RuntimeWorkRpcHandler {
    pub(super) fn validate_session_start(
        &self,
        link: Option<&RuntimeTaskLink>,
        payload: &Value,
    ) -> Result<bool, AppIpcError> {
        if payload.get("startNewSession").is_none() {
            return Ok(false);
        }
        let start = payload["startNewSession"]
            .as_bool()
            .ok_or_else(|| AppIpcError::new("bad_request", "startNewSession must be a boolean"))?;
        if !start {
            return Ok(false);
        }
        let link = link
            .filter(|link| sessions::is_identity_conversation(link))
            .ok_or_else(|| {
                AppIpcError::new(
                    "bad_request",
                    "Session boundaries require a persistent stand-in conversation",
                )
            })?;
        if payload["expectedThreadId"].as_str() != link.thread_id.as_deref()
            || link.thread_id.is_none()
        {
            return Err(AppIpcError::new(
                "session_conflict",
                "The active conversation session changed; refresh before starting a session",
            ));
        }
        if self.is_busy_local_task(&link.local_task_id)
            || !Self::conversation_session_can_close(link)
            || request_user_input_response(payload).is_some()
            || super::tasks::retry_source_turn_id(payload).is_some()
        {
            return Err(AppIpcError::new(
                "session_busy",
                "Finish the current execution, questions and approvals before starting a session",
            ));
        }
        Ok(true)
    }

    fn conversation_session_can_close(link: &RuntimeTaskLink) -> bool {
        !link.running
            && !super::stand_in_subagents::has_pending_native_children(link)
            && link.interaction_status.as_deref().is_none_or(str::is_empty)
            && link.goal_status.as_deref() != Some("active")
            && link.status != "archived"
    }

    pub(super) fn automatic_segment_boundary(
        &self,
        link: &RuntimeTaskLink,
        payload: &Value,
        over_capacity: bool,
    ) -> Option<String> {
        let thread = link.thread_id.as_ref()?;
        if !sessions::is_identity_conversation(link)
            || (!sessions::has_rollout_boundary(link)
                && !(over_capacity
                    && self
                        .store
                        .active_segment_bytes(&link.local_task_id, thread)
                        .unwrap_or(0)
                        > 0))
            || request_user_input_response(payload).is_some()
            || super::tasks::retry_source_turn_id(payload).is_some()
            || !Self::conversation_session_can_close(link)
            || self.is_busy_for_message_sequence(&link.local_task_id)
        {
            return None;
        }
        Some(thread.clone())
    }

    pub(super) fn observe_conversation_rollout(
        &self,
        task: &str,
        thread: &str,
        request: &ExecutionRequest,
    ) {
        let observe = self
            .store
            .read_loaded_task(task, |link| {
                sessions::is_identity_conversation(link)
                    && link.thread_id.as_deref() == Some(thread)
            })
            .unwrap_or(false);
        if !observe {
            return;
        }
        let Ok(permit) = Arc::clone(&self.history_measurement_slots).try_acquire_owned() else {
            self.store.defer_segment_measurement(task, thread);
            return;
        };
        let explicit_home = crate::agents::instance_home::request_home(request);
        let home = explicit_home
            .clone()
            .unwrap_or_else(crate::agents::wework_codex_home);
        let state_home = explicit_home
            .unwrap_or_else(|| super::super::native_transcript::codex_state_home(&home));
        let thread = thread.to_owned();
        let task = task.to_owned();
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let threshold = env::var("WEWORK_E2E_ASSISTANT_SEGMENT_BYTES")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|value| *value != 0)
                .unwrap_or(ROTATE_AT_BYTES);
            match super::history_inventory::thread_rollout_bytes(
                &home,
                &state_home.join("state_5.sqlite"),
                &thread,
            ) {
                Ok(Some(bytes)) => {
                    store.observe_active_segment(&task, &thread, bytes);
                    let needs_boundary = |link: &RuntimeTaskLink| {
                        link.thread_id.as_deref() == Some(thread.as_str())
                            && !sessions::has_rollout_boundary(link)
                    };
                    if bytes < threshold
                        || store.read_loaded_task(&task, needs_boundary) != Some(true)
                    {
                        return;
                    }
                    let result = store.try_update_task_when(&task, needs_boundary, |link| {
                        link.runtime_handle[sessions::ROLLOUT_OBSERVATION] =
                            json!({"threadId":thread,"bytes":bytes});
                    });
                    if let Err(error) = result {
                        store.defer_segment_measurement(&task, &thread);
                        log_executor_event(
                            "assistant rollout observation failed",
                            &[("task_id", task), ("error", error.to_string())],
                        );
                    }
                }
                Ok(None) => store.defer_segment_measurement(&task, &thread),
                Err(error) => {
                    store.defer_segment_measurement(&task, &thread);
                    log_executor_event(
                        "assistant rollout measurement deferred",
                        &[("task_id", task), ("error", error.to_string())],
                    );
                }
            }
        });
    }

    pub(super) fn recover_segment_measurements(
        &self,
        cursor: &mut Option<String>,
        closed_cursor: &mut Option<ClosedRolloutMeasurement>,
    ) {
        let closed = self
            .store
            .pending_closed_rollout_measurements(closed_cursor.as_ref(), 2);
        if closed.is_empty() {
            *closed_cursor = None;
        }
        let mut active_slots = 4;
        for measurement in closed {
            let Ok(permit) = Arc::clone(&self.history_measurement_slots).try_acquire_owned() else {
                break;
            };
            *closed_cursor = Some(measurement.clone());
            active_slots -= 1;
            let handler = self.clone();
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                let result = handler.measure_closed_rollout(&measurement);
                if let Err(error) = result {
                    log_executor_event(
                        "closed assistant rollout measurement deferred",
                        &[
                            ("task_id", measurement.task_id),
                            ("thread_id", measurement.thread_id),
                            ("error", error),
                        ],
                    );
                }
            });
        }
        let candidates = self
            .store
            .pending_segment_measurements(cursor.as_deref(), active_slots);
        for (task, thread) in &candidates {
            if let Some(request) = self
                .store
                .read_loaded_task(task, runtime_event_request_from_link)
            {
                self.observe_conversation_rollout(task, thread, &request);
            }
        }
        *cursor = candidates.last().map(|(task, _)| task.clone());
    }

    fn measure_closed_rollout(&self, measurement: &ClosedRolloutMeasurement) -> Result<(), String> {
        let home = Path::new(&measurement.native_home);
        let client = self.conversation_history_client_at(home)?;
        let state_home = if client.has_dedicated_home() {
            home.to_owned()
        } else {
            super::super::native_transcript::codex_state_home(home)
        };
        let bytes = super::history_inventory::thread_rollout_bytes(
            home,
            &state_home.join("state_5.sqlite"),
            &measurement.thread_id,
        )
        .map_err(|error| error.to_string())?;
        if let Some(bytes) = bytes {
            self.store
                .observe_closed_rollout(measurement, bytes)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub(super) fn read_transcript(
        &self,
        payload: Value,
    ) -> futures_util::future::BoxFuture<'_, Result<Value, AppIpcError>> {
        // Keep native reader futures out of every caller's authorization/transport frame.
        Box::pin(self.read_conversation_transcript(payload))
    }

    async fn read_conversation_transcript(&self, payload: Value) -> Result<Value, AppIpcError> {
        let task = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let Some(link) = self
            .store
            .get_task_summary(&task)
            .filter(sessions::is_identity_conversation)
        else {
            return self.read_thread_transcript(payload, None).await;
        };
        let ids = sessions::thread_ids(&link).map_err(|_| {
            AppIpcError::new(
                "invalid_session_state",
                "Conversation session history is invalid",
            )
        })?;
        if ids.is_empty() {
            return self.read_thread_transcript(payload, None).await;
        }
        let before = string_field(&payload, "beforeCursor")
            .or_else(|| string_field(&payload, "before_cursor"));
        let after = string_field(&payload, "afterCursor")
            .or_else(|| string_field(&payload, "after_cursor"));
        if before.is_some() && after.is_some() {
            return Err(invalid_cursor());
        }
        let cursor = before
            .as_deref()
            .or(after.as_deref())
            .map(decode_cursor)
            .transpose()?
            .flatten();
        let current = ids.last().unwrap();
        let requested = runtime_session_id_from_payload(&payload);
        let from_start = after.as_deref() == Some("start");
        let thread = if let Some(cursor) = &cursor {
            if cursor.task != task || cursor.ascending != after.is_some() {
                return Err(invalid_cursor());
            }
            cursor.thread.clone()
        } else if from_start {
            ids.first().unwrap().clone()
        } else if before.is_some() || after.is_some() {
            requested.clone().unwrap_or_else(|| current.clone())
        } else {
            current.clone()
        };
        let index = ids
            .iter()
            .position(|id| id == &thread)
            .ok_or_else(invalid_cursor)?;
        if requested.as_ref().is_some_and(|id| !ids.contains(id)) {
            return Err(invalid_cursor());
        }
        let all = payload["navigationOnly"] == true
            || payload["navigation_only"] == true
            || payload["includeFullContent"] == true
            || payload["include_full_content"] == true;
        if all && cursor.is_none() && before.is_none() && after.is_none() {
            return self.read_session_collection(payload, &link, &ids).await;
        }
        let mut page_payload = payload;
        for key in [
            "beforeCursor",
            "afterCursor",
            "before_cursor",
            "after_cursor",
        ] {
            page_payload.as_object_mut().unwrap().remove(key);
        }
        if let Some(cursor) = &cursor {
            if let Some(native) = &cursor.native {
                page_payload[if cursor.ascending {
                    "afterCursor"
                } else {
                    "beforeCursor"
                }] = json!(native);
            } else if cursor.ascending {
                page_payload["afterCursor"] = json!(
                    super::super::codex_transcript_search::first_history_cursor()
                        .map_err(|error| AppIpcError::new("history_cursor_invalid", error))?
                );
            }
        } else if let Some(native) = before.as_ref().or(after.as_ref()) {
            page_payload[if after.is_some() {
                "afterCursor"
            } else {
                "beforeCursor"
            }] = json!(native);
        }
        page_payload["sessionReadAscending"] = json!(after.is_some());
        let mut response = self
            .read_session_page(page_payload, &link, &ids, index)
            .await?;
        for (ascending, key, has_more) in [
            (false, "beforeCursor", "hasMoreBefore"),
            (true, "afterCursor", "hasMoreAfter"),
        ] {
            let native = response[key].as_str().map(str::to_owned);
            let next = if native.is_some() {
                Some(encode_cursor(&task, &thread, native, ascending))
            } else {
                let neighbor = if ascending {
                    ids.get(index + 1)
                } else {
                    index.checked_sub(1).and_then(|index| ids.get(index))
                };
                neighbor.map(|thread| encode_cursor(&task, thread, None, ascending))
            };
            response[has_more] = json!(next.is_some());
            response[key] = json!(next);
        }
        Ok(response)
    }

    pub(super) fn conversation_history_client(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<CodexAppServerClient, String> {
        let Some(home) = link.runtime_handle[sessions::SEGMENT_NATIVE_HOME]
            .as_str()
            .map(Path::new)
            .filter(|_| sessions::is_identity_conversation(link))
        else {
            return self
                .codex_app_server
                .for_request(&runtime_event_request_from_link(link));
        };
        self.conversation_history_client_at(home)
    }

    pub(super) fn conversation_history_client_at(
        &self,
        home: &Path,
    ) -> Result<CodexAppServerClient, String> {
        if home == crate::agents::wework_codex_home() {
            return Ok(self.codex_app_server.clone());
        }
        let root = wegent_runtime_config::home::workbench_root()?;
        let relative = home
            .strip_prefix(root)
            .map_err(|_| "Assistant history belongs to an unavailable Codex Home")?;
        if !relative
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
            || !(relative.starts_with("agents") || relative.starts_with("personal-teams"))
        {
            return Err("Assistant history has an invalid Codex Home".into());
        }
        self.codex_app_server.for_home(home.to_owned())
    }

    pub(super) fn conversation_contains_thread(&self, task: &str, thread: &str) -> bool {
        self.store
            .read_task(task, |link| {
                sessions::is_identity_conversation(link)
                    && (link.thread_id.as_deref() == Some(thread)
                        || sessions::is_closed_thread(link, thread))
            })
            .unwrap_or(false)
    }

    async fn read_session_page(
        &self,
        mut payload: Value,
        link: &RuntimeTaskLink,
        ids: &[String],
        index: usize,
    ) -> Result<Value, AppIpcError> {
        let thread = ids[index].as_str();
        // Rollout positions restart in each session. Counting back from the
        // active thread keeps offsets stable when older sessions expire.
        let session_offset = index as i64 - (ids.len() - 1) as i64;
        payload["threadId"] = json!(thread);
        let historical = link.thread_id.as_deref() != Some(thread);
        if historical {
            payload["refresh"] = json!(false);
            payload["forceRefresh"] = json!(false);
        }
        let mut page = self
            .read_thread_transcript(
                payload,
                historical.then(|| sessions::history_link(link, thread)),
            )
            .await?;
        if !self.conversation_contains_thread(&link.local_task_id, thread) {
            return Err(invalid_cursor());
        }
        page["sessionThreadId"] = json!(thread);
        page["historyPrunedThrough"] =
            link.runtime_handle[sessions::HISTORY_PRUNED_THROUGH].clone();
        // Clients continue the logical task; message metadata still identifies its native execution.
        page["threadId"] = json!(link.thread_id);
        if historical {
            page["running"] = json!(self.is_active_local_task(&link.local_task_id));
            page["contextUsage"] = Value::Null;
        }
        for key in ["messages", "turns", "turnNavigation", "runtimeTurns"] {
            if let Some(items) = page[key].as_array_mut() {
                for item in items {
                    item["sessionThreadId"] = json!(thread);
                    if historical && matches!(key, "turns" | "runtimeTurns") {
                        item["sessionOffset"] = json!(session_offset);
                    }
                }
            }
        }
        Ok(page)
    }

    async fn read_session_collection(
        &self,
        payload: Value,
        link: &RuntimeTaskLink,
        ids: &[String],
    ) -> Result<Value, AppIpcError> {
        let mut result = json!({});
        let mut messages = Vec::new();
        let mut turns = Vec::new();
        let mut navigation = Vec::new();
        let mut runtime_turns = Vec::new();
        for index in 0..ids.len() {
            let mut page = self
                .read_session_page(payload.clone(), link, ids, index)
                .await?;
            for (key, target) in [
                ("messages", &mut messages),
                ("turns", &mut turns),
                ("runtimeTurns", &mut runtime_turns),
                ("turnNavigation", &mut navigation),
            ] {
                if let Some(rows) = page[key].as_array_mut() {
                    target.append(rows);
                }
            }
            result = page;
        }
        self.ensure_current_history_watermark(link)?;
        result["messages"] = json!(messages);
        result["turns"] = json!(turns);
        result["turnNavigation"] = json!(navigation);
        result["runtimeTurns"] = json!(runtime_turns);
        Ok(result)
    }

    pub(super) async fn search_conversation_sessions(
        &self,
        payload: Value,
        link: &RuntimeTaskLink,
    ) -> Result<Value, AppIpcError> {
        let closed = sessions::closed_sessions(link).map_err(|_| {
            AppIpcError::new(
                "invalid_session_state",
                "Conversation session history is invalid",
            )
        })?;
        let limit = integer_field(&payload, "limit")
            .and_then(|limit| usize::try_from(limit).ok())
            .filter(|limit| *limit > 0)
            .unwrap_or(250)
            .min(250);
        let mut matches = Vec::new();
        let mut total = 0_u64;
        let mut capped = false;
        let mut historical = sessions::history_link_for_home(link, "", None);
        let active = link
            .thread_id
            .as_deref()
            .into_iter()
            .map(|thread| (thread, None, false));
        let segments = closed.iter().rev().map(|segment| {
            (
                segment.thread_id.as_str(),
                segment.native_home.as_deref(),
                true,
            )
        });
        // All segments share this task's immutable presentation snapshot.
        let presentations = OnceLock::new();
        for (thread, home, is_historical) in active.chain(segments) {
            if matches.len() == limit {
                capped = true;
                break;
            }
            let mut request = payload.clone();
            request["threadId"] = json!(thread);
            request["limit"] = json!(limit - matches.len());
            let native_link = if is_historical {
                historical.thread_id = Some(thread.into());
                historical.runtime_handle[sessions::SEGMENT_NATIVE_HOME] = json!(home);
                &historical
            } else {
                link
            };
            let result = self
                .search_thread_transcript(&request, Some(native_link), &presentations)
                .await?;
            total += result["totalMatches"].as_u64().unwrap_or(0);
            capped |= result["isCapped"] == true;
            for mut entry in result["matches"].as_array().cloned().unwrap_or_default() {
                if let Some(native) = entry["cursor"].as_str() {
                    entry["cursor"] = json!(encode_cursor(
                        &link.local_task_id,
                        thread,
                        Some(native.into()),
                        false
                    ));
                }
                entry["sessionThreadId"] = json!(thread);
                matches.push(entry);
            }
        }
        self.ensure_current_history_watermark(link)?;
        Ok(json!({"success":true,"totalMatches":total,"isCapped":capped,"matches":matches}))
    }

    fn ensure_current_history_watermark(&self, link: &RuntimeTaskLink) -> Result<(), AppIpcError> {
        let pruned_through = &link.runtime_handle[sessions::HISTORY_PRUNED_THROUGH];
        if !self
            .store
            .read_task(&link.local_task_id, |current| {
                &current.runtime_handle[sessions::HISTORY_PRUNED_THROUGH] == pruned_through
            })
            .unwrap_or(false)
        {
            return Err(invalid_cursor());
        }
        Ok(())
    }
}
