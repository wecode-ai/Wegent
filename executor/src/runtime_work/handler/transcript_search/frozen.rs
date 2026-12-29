// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::queries::FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX;
use crate::runtime_work::handler::transcript_read_link::indexed_message_presentations;
use crate::runtime_work::transcript_work::{self, Cancellation};

const PAGE: usize = 64;

pub(super) struct Search {
    store: RuntimeWorkStore,
    task: String,
    attempt: crate::runtime_work::store::HandoffAttempt,
    session: Option<String>,
    count: usize,
    first_frozen_id: Option<String>,
}

struct Query {
    query: String,
    limit: usize,
    outcome_only: bool,
}

fn storage_error(error: std::io::Error) -> AppIpcError {
    AppIpcError::new("runtime_storage_unavailable", error.to_string())
}

fn changed() -> AppIpcError {
    AppIpcError::new("stale_transcript", "Conversation changed during search")
}

fn active_handoff(link: &RuntimeTaskLink, requested: Option<&str>) -> bool {
    link.handoff_count > 0
        && !link.ephemeral
        && !link.has_platform_history()
        && !crate::runtime_work::conversation_sessions::is_identity_conversation(link)
        && requested.is_none_or(|id| runtime_session_id_from_link(link).as_deref() == Some(id))
}

pub(in crate::runtime_work::handler) fn handoff_match_link(
    store: &RuntimeWorkStore,
    task: &str,
    requested: Option<&str>,
    native: bool,
) -> Result<Option<(RuntimeTaskLink, bool)>, AppIpcError> {
    if native {
        // The provider supplies the match window. Select prompts by its item
        // and turn IDs in native_transcript_page_link once the read completes.
        return Ok(store
            .read_indexed_task(task, |link, index| {
                (active_handoff(link, requested)
                    && runtime_has_provider_transcript_reader(&link.runtime)
                    && runtime_session_id_from_link(link).is_some()
                    && !provider_transcript_is_unmaterialized(link))
                .then(|| (link.indexed_overview(index), true))
            })
            .flatten());
    }
    // A cached cursor belongs to the same active slice as its search. In
    // particular an imported cache may start with the entire frozen history.
    Search::prepare(store, task, requested)?
        .map(|scope| scope.active_link())
        .transpose()
}

impl Search {
    pub(super) fn prepare(
        store: &RuntimeWorkStore,
        task: &str,
        requested: Option<&str>,
    ) -> Result<Option<Self>, AppIpcError> {
        let Some((segment, session, cached_len)) = store
            .read_task(task, |link| {
                if !active_handoff(link, requested) {
                    return None;
                }
                let session = runtime_session_id_from_link(link);
                let cached_len = link.runtime_handle["messages"]
                    .as_array()
                    .map_or(0, Vec::len);
                Some((link.active_segment_id.clone(), session, cached_len))
            })
            .flatten()
        else {
            return Ok(None);
        };
        // Pin retries before copying the active cache. A retry reuses the
        // segment ID but replaces the first turn.
        let attempt = store
            .active_handoff_attempt(task)
            .map_err(storage_error)?
            .filter(|attempt| segment.as_ref() == Some(&attempt.segment_id))
            .ok_or_else(changed)?;
        let count = store
            .frozen_handoff_end_and_count(task)
            .map_err(storage_error)?
            .map_or(0, |(_, count)| count);
        // Imported caches may include the frozen prefix. Resolve its identity
        // outside the index lock, before copying messages or selecting prompts.
        let first_frozen_id = if count > 0 && cached_len >= count {
            store.first_frozen_message_id(task).map_err(storage_error)?
        } else {
            None
        };
        Ok(Some(Self {
            store: store.clone(),
            task: task.to_owned(),
            attempt,
            session,
            count,
            first_frozen_id,
        }))
    }

    fn same_session(&self, link: &RuntimeTaskLink) -> bool {
        link.active_segment_id.as_ref() == Some(&self.attempt.segment_id)
            && runtime_session_id_from_link(link) == self.session
    }

    fn active_messages<'a>(&self, link: &'a RuntimeTaskLink) -> &'a [Value] {
        let messages = link.runtime_handle["messages"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        if messages.len() >= self.count
            && self
                .first_frozen_id
                .as_deref()
                .is_some_and(|id| messages[0]["id"] == id)
        {
            &messages[self.count..]
        } else {
            messages
        }
    }

    fn active_link(&self) -> Result<(RuntimeTaskLink, bool), AppIpcError> {
        self.store
            .read_indexed_task(&self.task, |link, index| {
                if !self.same_session(link) {
                    return Err(changed());
                }
                let Some(thread) = self
                    .session
                    .as_deref()
                    .filter(|_| runtime_has_provider_transcript_reader(&link.runtime))
                else {
                    let messages = self.active_messages(link);
                    let completed = completed_transcript_messages(link);
                    let rows = indexed_message_presentations(
                        link,
                        index,
                        messages.iter().chain(&completed),
                        None,
                    )?;
                    let mut active = link.indexed_overview(index);
                    set_runtime_handle_messages(&mut active.runtime_handle, messages.to_vec());
                    active.runtime_handle["completedTranscriptMessages"] = Value::Array(completed);
                    active.runtime_handle["userMessagePresentations"] = Value::Array(rows);
                    return Ok((active, false));
                };
                let rows = index
                    .thread_candidates(thread)
                    .into_iter()
                    .map(|ordinal| {
                        link.runtime_handle["userMessagePresentations"]
                            .get(ordinal)
                            .cloned()
                            .ok_or_else(changed)
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                let mut active = link.navigation_snapshot();
                if !rows.is_empty() {
                    active.runtime_handle["userMessagePresentations"] = Value::Array(
                        super::super::handoff::filter_presentations_for_codex_thread(rows, thread),
                    );
                }
                // The snapshot omits transcript bodies and turn mappings. Keep their
                // evidence for the provider guard, and copy messages only for pending turns.
                let materialized = has_provider_history_evidence(link)
                    || !provider_transcript_is_unmaterialized(&active);
                if !materialized {
                    set_runtime_handle_messages(
                        &mut active.runtime_handle,
                        self.active_messages(link).to_vec(),
                    );
                }
                Ok((active, materialized))
            })
            .ok_or_else(changed)?
    }

    pub(super) async fn run(
        self,
        handler: &RuntimeWorkRpcHandler,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let Some(query) = string_field(payload, "query") else {
            return Ok(transcript_search_response(Vec::new(), 0, false));
        };
        let (limit, outcome_only) = search_options(payload);
        let query = Query {
            query,
            limit,
            outcome_only,
        };
        let (link, materialized) = self.active_link()?;
        let active = handler
            .search_thread(payload, Some(&link), &OnceLock::new(), materialized)
            .await?;
        drop(link);
        transcript_work::run(move |cancel| {
            let result = self.scan(active, cancel, &query)?;
            if self
                .store
                .active_handoff_attempt(&self.task)
                .map_err(storage_error)?
                .as_ref()
                != Some(&self.attempt)
                || self
                    .store
                    .read_task(&self.task, |link| self.same_session(link))
                    != Some(true)
            {
                return Err(changed());
            }
            Ok(result)
        })
        .await
    }

    fn scan(
        &self,
        mut active: Value,
        cancel: &Cancellation,
        query: &Query,
    ) -> Result<Value, AppIpcError> {
        let mut matches = std::mem::take(active["matches"].as_array_mut().ok_or_else(changed)?);
        let mut total = active["totalMatches"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(changed)?;
        let mut remaining = self.count;
        let mut before = None;
        let mut carry = VecDeque::new();
        // Prioritize the current session like conversation-session search, then
        // return the retained matches in transcript order.
        while remaining > 0 && matches.len() < query.limit {
            cancel.check()?;
            let size = remaining.min(PAGE);
            let (mut rows, more) = self
                .store
                .read_frozen_handoff_messages_before(&self.task, before, size)
                .map_err(storage_error)?;
            remaining -= size;
            if rows.len() != size || more != (remaining > 0) {
                return Err(changed());
            }
            before = Some(rows[0].0);
            // Do not split a canonical turn at a storage page boundary. A
            // failed final answer can change visibility of the entire turn.
            let keep = if more {
                transcript_message_turn_id(&rows[0].1).map_or(0, |turn| {
                    rows.iter()
                        .take_while(|(_, message)| {
                            transcript_message_turn_id(message).as_ref() == Some(&turn)
                        })
                        .count()
                })
            } else {
                0
            };
            if keep != rows.len()
                || carry.front().is_some_and(|(_, message)| {
                    transcript_message_turn_id(message) != transcript_message_turn_id(&rows[0].1)
                })
            {
                let mut complete = rows.split_off(keep);
                complete.extend(carry.drain(..));
                let (page, count) =
                    self.search_page(complete, query, query.limit - matches.len())?;
                total += count;
                matches.splice(0..0, page);
            }
            for row in rows.into_iter().rev() {
                carry.push_front(row);
            }
        }
        let capped = remaining > 0 || total > matches.len() || active["isCapped"] == true;
        Ok(transcript_search_response(matches, total, capped))
    }

    fn presentations(&self, messages: &[Value]) -> Result<Vec<Value>, AppIpcError> {
        let turns = messages
            .iter()
            .filter(|m| m["role"] == "user")
            .filter_map(transcript_message_turn_id)
            .collect::<Vec<_>>();
        let turns = turns.iter().map(String::as_str).collect();
        let clients = messages.iter().filter_map(presentation_client_id).collect();
        self.store
            .read_indexed_task(&self.task, |link, index| {
                if !self.same_session(link) {
                    return Err(changed());
                }
                let mut rows = Vec::new();
                for ordinal in index.matching(None, &turns, &clients) {
                    let row = link.runtime_handle["userMessagePresentations"]
                        .get(ordinal)
                        .ok_or_else(changed)?;
                    if row["retiredByRevision"] != true {
                        let mut row = row.clone();
                        row["ensureVisible"] = json!(false);
                        rows.push(row);
                    }
                }
                Ok(rows)
            })
            .ok_or_else(changed)?
    }

    fn search_page(
        &self,
        rows: Vec<(i64, Value)>,
        query: &Query,
        limit: usize,
    ) -> Result<(Vec<Value>, usize), AppIpcError> {
        let (ordinals, mut messages): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
        let presentations = self.presentations(&messages)?;
        attach_user_message_presentations(&mut messages, presentations);
        // Scrollback takes an exclusive ordinal, not the dense visible position.
        // Include the rest of the turn when it fits the smallest scrollback page.
        let mut turn_ends = HashMap::new();
        for (index, message) in messages.iter().enumerate() {
            if let Some(id) = transcript_message_turn_id(message) {
                turn_ends.insert(id, index);
            }
        }
        let mut visible = Vec::new();
        let mut anchors = Vec::new();
        for (index, message) in messages.into_iter().enumerate() {
            if message["suppressedUserMessage"] != true {
                let end = transcript_message_turn_id(&message)
                    .and_then(|id| turn_ends.get(&id).copied())
                    .filter(|end| *end - index < 10)
                    .unwrap_or(index);
                visible.push(message);
                anchors.push(ordinals[end].checked_add(1).ok_or_else(changed)?);
            }
        }
        Ok(search_messages_with_cursor(
            &visible,
            &query.query,
            limit,
            query.outcome_only,
            |index, _| format!("{FROZEN_HANDOFF_BEFORE_CURSOR_PREFIX}{}", anchors[index]),
        ))
    }
}
