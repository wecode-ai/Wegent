// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Bounded native reads must not copy an unrelated cached transcript under the task lock.
use super::super::transcript_page::{cursor_offset, TranscriptPageWindow};
use super::super::transcript_work::Cancellation;
use super::transcript_overlays::{is_running_runtime_command, is_runtime_user_interaction};
use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) fn transcript_identity(&self, task_id: &str) -> Result<Value, AppIpcError> {
        let link = self
            .store
            .task_overview(task_id)
            .filter(|link| link.status != "archived" && !self.archived_link_is_deleted(link))
            .ok_or_else(|| {
                AppIpcError::new("not_found", "Conversation no longer exists on this Runtime")
            })?;
        // Continuation reuses transcript authorization but needs no message
        // projection, provider I/O or admission to the history CPU workers.
        Ok(json!({
            "taskId": link.local_task_id,
            "workspacePath": link.workspace_path,
            "runtime": link.runtime,
            "origin": link.runtime_handle.get("origin"),
            "personalRuntimeControl": link.runtime_handle["personalRuntimeControl"] == true,
            "turns": [],
            "messages": [],
            "running": self.is_active_local_task(task_id),
        }))
    }

    pub(super) fn reconcile_native_transcript_terminal(&self, task_id: &str, thread: &Value) {
        if thread["timeline"] != true || self.is_active_local_task(task_id) {
            return;
        }
        let Some(turn) = thread["turns"]
            .as_array()
            .and_then(|turns| turns.last())
            .filter(|turn| turn["id"].is_string() && turn["timelineCompleted"] == true)
        else {
            return;
        };
        let (status, turn_status) = match turn["status"].as_str() {
            Some("completed") => ("done", "completed"),
            Some("failed") => ("failed", "failed"),
            Some("interrupted" | "cancelled") => ("cancelled", "interrupted"),
            _ => return,
        };
        let Some(completed_at) = timestamp_ms_field(turn, "completedAt") else {
            return;
        };
        let needs_repair = |link: &RuntimeTaskLink| {
            let failure = &link.runtime_handle["startupFailure"];
            let newer_failure = failure["subtaskId"].is_string()
                && timestamp_ms_field(failure, "createdAt").is_some()
                && timestamp_ms_field(failure, "failedAt")
                    .is_some_and(|failed_at| failed_at > completed_at);
            !newer_failure
                && link.runtime == "codex"
                && !link.running
                && link.status != "archived"
                && link.execution_state.is_none()
                && link.thread_id.as_deref() == thread["id"].as_str()
                && turn["id"] == link.runtime_handle["lastTurnId"]
                && (link.status != status
                    || link.turn_status.as_deref() != Some(turn_status)
                    || link.completed_at != Some(completed_at)
                    || link.thread_status != "idle")
        };
        if self.store.read_task(task_id, needs_repair) != Some(true) {
            return;
        }
        if let Err(error) = self
            .store
            .update_task_metadata_when(task_id, needs_repair, |link| {
                link.status = status.into();
                link.turn_status = Some(turn_status.into());
                link.completed_at = Some(completed_at);
                link.thread_status = "idle".into();
            })
        {
            eprintln!("[runtime-work] native terminal metadata repair failed: {error}");
        }
    }

    pub(super) fn accepted_reconciliation_ids(
        &self,
        task_id: &str,
        response: &Value,
        requested: &[String],
    ) -> Option<Vec<String>> {
        let thread_id = response["threadId"].as_str()?;
        self.store
            .read_indexed_task(task_id, |link, index| {
                if runtime_session_id_from_link(link).as_deref() != Some(thread_id) {
                    return None;
                }
                Some(
                    requested
                        .iter()
                        .filter(|id| index.has_bound_client(&link.runtime_handle, id))
                        .cloned()
                        .collect(),
                )
            })
            .flatten()
    }

    pub(super) fn read_bounded_claude_transcript(
        &self,
        task: &str,
        requested_session: Option<&str>,
        limit: Option<usize>,
        before: Option<&str>,
        after: Option<&str>,
        revision_candidates: Option<&[String]>,
    ) -> Result<Option<Value>, AppIpcError> {
        if before
            .or(after)
            .is_some_and(|cursor| cursor_offset(cursor).is_none())
        {
            return Ok(None);
        }
        let eligible = |link: &RuntimeTaskLink| {
            matches!(link.runtime.as_str(), "claude_code" | "acp")
                && !link.has_platform_history()
                && !link.ephemeral
                && (link.handoff_count > 0 || link.status != "interrupted")
                && superseded_transcript_turn_ids(&link.runtime_handle).is_empty()
                && requested_session.is_none_or(|requested| {
                    runtime_session_id_from_link(link).as_deref() == Some(requested)
                })
        };
        let Some(handoff) = self
            .store
            .read_task(task, |link| {
                eligible(link).then_some(link.handoff_count > 0)
            })
            .flatten()
        else {
            return Ok(None);
        };
        if !handoff && self.pending_claude_approval_message(task).is_some() {
            return Ok(None);
        }
        let storage_error = |error: std::io::Error| {
            AppIpcError::new("runtime_storage_unavailable", error.to_string())
        };
        let window = |total| TranscriptPageWindow::new(total, limit, before, after);
        let execution = if handoff {
            self.active_local_execution_id(task)
        } else {
            None
        };
        let Some(mut stored) = self
            .store
            .visible_transcript_page(task, revision_candidates, |total| window(total).range)
            .map_err(storage_error)?
            .filter(|stored| stored.total > 0 && eligible(&stored.task))
        else {
            return Ok(None);
        };
        let Some(presentations) = stored.projections else {
            return Ok(None);
        };
        attach_user_message_presentations_for_page(
            &mut stored.messages,
            presentations,
            &[],
            &[],
            true,
            true,
        );
        // A live approval is one extra assistant row after the durable history.
        // Earlier pages already have a successor and never need its blocks.
        let approval = if execution.is_some() && stored.range.end == stored.total {
            self.pending_claude_approval_message(task)
        } else {
            None
        };
        // Do not mix a newer execution's approval into the SQLite snapshot.
        let current = self.active_local_execution_id(task);
        let approval = approval.filter(|_| current == execution);
        let running = current.is_some();
        let selected = window(stored.total + usize::from(approval.is_some()));
        if selected.range.contains(&stored.total) {
            // Adding the tail can displace the oldest row of a full backward page.
            stored
                .messages
                .drain(..selected.range.start - stored.range.start);
            stored.messages.extend(approval);
        }
        // SQLite restores "running" as interrupted. Only the active segment's
        // tail may own a restart diagnostic, never a live or just-settled turn.
        if stored.task.runtime == "claude_code"
            && stored.task.status == "interrupted"
            && !running
            && (execution.is_some()
                || stored.range.end < stored.total
                || self
                    .store
                    .frozen_handoff_end_and_count(task)
                    .map_err(storage_error)?
                    .is_some_and(|(_, frozen)| stored.total <= frozen))
        {
            stored.task.status.clear();
        }
        let link = &stored.task;
        normalize_overload_recovery_messages(&mut stored.messages, &link.runtime_handle);
        debug_assert_eq!(selected.range.len(), stored.messages.len());
        let response = transcript_response(TranscriptResponseInput {
            canonical_turns: None,
            local_task_id: task.to_owned(),
            workspace_path: link.workspace_path.clone(),
            runtime: link.runtime.clone(),
            messages: Vec::new(),
            context_usage: None,
            running,
            pagination: TranscriptPagination::Page(selected.into_page(stored.messages)),
            full_content: false,
            conversation_context_only: false,
            turn_item_source: TranscriptTurnItemSource::CachedMessages,
            turn_navigation: Vec::new(),
        });
        Ok(Some(finalize_cached_transcript(
            response,
            link,
            running,
            false,
            stored.revision_sources.into_iter().collect(),
        )))
    }

    pub(super) fn transcript_read_link(
        &self,
        task_id: &str,
        allow_unbound_handoff: bool,
    ) -> Result<Option<(RuntimeTaskLink, bool)>, AppIpcError> {
        self.store
            .read_indexed_task(task_id, |link, index| {
                if !runtime_has_provider_transcript_reader(&link.runtime)
                    || link.has_platform_history()
                    || link.ephemeral
                {
                    return None;
                }
                if runtime_session_id_from_link(link).is_some() {
                    return (!provider_transcript_is_unmaterialized(link))
                        .then(|| Ok((link.indexed_overview(index), true)));
                }
                // Handoff clears the outgoing cache. Before the first thread binds,
                // SQLite owns the frozen prefix and startupFailure owns any diagnostic.
                if !allow_unbound_handoff || link.handoff_count == 0 {
                    return None;
                }
                Some(unbound_handoff_link(link, index).map(|active| (active, false)))
            })
            .flatten()
            .transpose()
    }

    pub(super) fn native_transcript_page_link(
        &self,
        task_id: &str,
        thread: &Value,
        cancellation: &Cancellation,
    ) -> Result<Option<RuntimeTaskLink>, AppIpcError> {
        self.store
            .read_native_transcript_task(task_id, |link, index, completed| {
                page_link(link, index, completed, thread, cancellation)
            })
            .transpose()
    }
}

fn unbound_handoff_link(
    link: &RuntimeTaskLink,
    index: &crate::runtime_work::store::PresentationIndex,
) -> Result<RuntimeTaskLink, AppIpcError> {
    let mut active = link.indexed_overview(index);
    let messages = cached_runtime_transcript_messages(link);
    // The first send can have a presentation before it has a native row. Keep
    // that input even when the active cache has already been cleared.
    let opening = crate::runtime_work::util::execution_request_value(&link.runtime_handle)
        .and_then(presentation_client_id);
    let rows = indexed_message_presentations(link, index, messages.iter(), opening)?;
    active.runtime_handle["userMessagePresentations"] = Value::Array(rows);
    set_runtime_handle_messages(&mut active.runtime_handle, messages);
    Ok(active)
}

pub(super) fn indexed_message_presentations<'a>(
    link: &RuntimeTaskLink,
    index: &crate::runtime_work::store::PresentationIndex,
    messages: impl Iterator<Item = &'a Value>,
    opening: Option<&'a str>,
) -> Result<Vec<Value>, AppIpcError> {
    let mut clients = HashSet::new();
    let mut turn_ids = Vec::new();
    for message in messages {
        clients.extend(presentation_client_id(message));
        turn_ids.extend(transcript_message_turn_id(message));
    }
    clients.extend(opening);
    let turns = turn_ids.iter().map(String::as_str).collect();
    index
        .matching(
            runtime_session_id_from_link(link).as_deref(),
            &turns,
            &clients,
        )
        .into_iter()
        .map(|ordinal| indexed_presentation(link, ordinal))
        .collect()
}

fn indexed_presentation(link: &RuntimeTaskLink, ordinal: usize) -> Result<Value, AppIpcError> {
    link.runtime_handle["userMessagePresentations"]
        .get(ordinal)
        .cloned()
        .ok_or_else(|| AppIpcError::new("storage_error", "Invalid presentation position"))
}

pub(super) fn reconciliation_ids(payload: &Value) -> Result<Option<Vec<String>>, AppIpcError> {
    parse_reconciliation_ids(
        payload,
        "reconcileClientUserMessageIds",
        "Reconciliation message IDs",
    )
}

pub(super) fn revision_reconciliation_ids(
    payload: &Value,
) -> Result<Option<Vec<String>>, AppIpcError> {
    parse_reconciliation_ids(
        payload,
        "reconcileSupersededTurnIds",
        "Reconciliation turn IDs",
    )
}

fn parse_reconciliation_ids(
    payload: &Value,
    field: &str,
    label: &str,
) -> Result<Option<Vec<String>>, AppIpcError> {
    let Some(value) = payload.get(field) else {
        return Ok(None);
    };
    let values = value
        .as_array()
        .ok_or_else(|| AppIpcError::new("bad_request", format!("{label} must be an array")))?;
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for value in values {
        let id = value
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| {
                AppIpcError::new("bad_request", format!("{label} must be nonempty strings"))
            })?;
        if seen.insert(id) {
            ids.push(id.to_owned());
        }
    }
    Ok(Some(ids))
}

fn page_link(
    link: &RuntimeTaskLink,
    index: &crate::runtime_work::store::PresentationIndex,
    completed: Option<&crate::runtime_work::store::CompletedMessages>,
    thread: &Value,
    cancellation: &Cancellation,
) -> Result<RuntimeTaskLink, AppIpcError> {
    cancellation.check()?;
    let mut page = link.indexed_overview(index);
    let turns = thread["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    let turn_ids = turns
        .iter()
        .filter_map(|turn| turn["id"].as_str())
        .collect::<HashSet<_>>();
    let prompt_turns = turns
        .iter()
        .filter(|turn| {
            turn["ownsUserPresentation"] == true
                || turn["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| item_type(item) == "usermessage")
        })
        .filter_map(|turn| turn["id"].as_str())
        .collect::<HashSet<_>>();
    let item_ids = turns
        .iter()
        .flat_map(|turn| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |item| Some((turn["id"].as_str()?, item["id"].as_str()?)))
        })
        .collect::<HashSet<_>>();
    let user_ids = turns
        .iter()
        .flat_map(|turn| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| item_type(item) == "usermessage")
                .flat_map(|item| {
                    [
                        item["id"].as_str(),
                        item["clientId"].as_str(),
                        item["client_id"].as_str(),
                    ]
                })
                .flatten()
        })
        .collect::<HashSet<_>>();
    let mut presentations = Vec::new();
    for ordinal in index.matching(
        thread["id"].as_str().or(link.thread_id.as_deref()),
        &prompt_turns,
        &user_ids,
    ) {
        cancellation.check()?;
        presentations.push(indexed_presentation(link, ordinal)?);
    }
    page.runtime_handle["userMessagePresentations"] = Value::Array(presentations);
    if link.runtime_handle["completedTranscriptThreadId"] == link.thread_id.as_deref().unwrap_or("")
    {
        let mut messages = Vec::new();
        if let Some(cached) = link.runtime_handle["completedTranscriptMessages"].as_array() {
            let completed = completed.ok_or_else(|| {
                AppIpcError::new("storage_error", "Missing completed transcript index")
            })?;
            for ordinal in completed.overlay_positions(&turn_ids) {
                cancellation.check()?;
                let message = cached.get(ordinal).ok_or_else(|| {
                    AppIpcError::new("storage_error", "Invalid completed transcript position")
                })?;
                let turn = message["turnId"].as_str().unwrap_or_default();
                let on_page = turn_ids.contains(turn);
                let items = completed.overlay_items(ordinal, message, on_page);
                if let Some(message) =
                    overlay_message(message, items, turn, on_page, &item_ids, cancellation)?
                {
                    messages.push(message);
                }
            }
        }
        page.runtime_handle["completedTranscriptMessages"] = Value::Array(messages);
    }
    Ok(page)
}

fn overlay_message<'a>(
    message: &Value,
    items: impl Iterator<Item = &'a Value>,
    turn: &str,
    on_page: bool,
    native: &HashSet<(&str, &str)>,
    cancellation: &Cancellation,
) -> Result<Option<Value>, AppIpcError> {
    if message["role"] != "assistant" {
        return Ok(None);
    }
    let mut selected = Vec::new();
    let mut owns_overlay = false;
    for item in items {
        cancellation.check()?;
        let overlay = is_running_runtime_command(item)
            || (on_page
                && (is_runtime_user_interaction(item, turn)
                    || (item["type"] == "block"
                        && item["block"]["tool_name"] == "auto_approval_review")));
        if overlay {
            owns_overlay = true;
            selected.push(item.clone());
        } else if item["id"]
            .as_str()
            .is_some_and(|id| native.contains(&(turn, id)))
        {
            // The native page supplies the body; cached identities preserve neighboring order.
            selected.push(json!({"id":item["id"]}));
        }
    }
    if !owns_overlay {
        return Ok(None);
    }
    let mut projected = message
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| {
            !matches!(
                key.as_str(),
                "content" | "blocks" | "runtimeItems" | "fileChanges"
            )
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<Map<_, _>>();
    projected.insert("content".to_owned(), json!(""));
    projected.insert("runtimeItems".to_owned(), Value::Array(selected));
    Ok(Some(Value::Object(projected)))
}

#[cfg(test)]
mod receipt_tests {
    use super::*;

    #[test]
    fn receipt_queries_preserve_absence_and_reject_invalid_identities() {
        assert_eq!(reconciliation_ids(&json!({})).unwrap(), None);
        assert_eq!(
            reconciliation_ids(&json!({"reconcileClientUserMessageIds":[]})).unwrap(),
            Some(vec![])
        );
        assert_eq!(
            reconciliation_ids(&json!({"reconcileClientUserMessageIds":["a","a","b"]})).unwrap(),
            Some(vec!["a".into(), "b".into()])
        );
        for invalid in [json!(null), json!([""]), json!([" "]), json!([1])] {
            let error =
                reconciliation_ids(&json!({"reconcileClientUserMessageIds":invalid})).unwrap_err();
            assert_eq!(error.code, "bad_request");
        }
    }
}

#[cfg(test)]
pub(super) async fn handoff_page(handler: &RuntimeWorkRpcHandler, mut payload: Value) -> Value {
    let reads = handler.store.full_task_read_count();
    if payload.get("taskId").is_none() {
        payload["taskId"] = json!("task");
    }
    payload["transcriptProtocolVersion"] = json!(2);
    let response = handler
        .handle_app_runtime_rpc(
            json!({"method":"runtime.tasks.transcript","payload":payload}),
            LocalEndpointRole::Owner,
        )
        .await
        .unwrap();
    assert_eq!(handler.store.full_task_read_count(), reads);
    crate::runtime_work::transcript_transport::TranscriptDecoder::default()
        .push(&response)
        .unwrap()
        .unwrap()
}

#[cfg(test)]
mod bounded_claude_tests {
    use super::*;
    use crate::runtime_work::store::PortableTurnStatus;
    use crate::runtime_work::store::ShellTurnRevision;

    #[test]
    fn active_claude_input_is_not_a_completed_turn() {
        let link = RuntimeTaskLink::new_pending_with_runtime(
            "opening".into(),
            "/tmp/claude".into(),
            "Claude".into(),
            "claude_code",
        );
        let page =
            |messages| cached_transcript_response(&link, vec![], messages, true, None, None, None);
        let input = json!({"id":"input","turnId":"current","role":"user","status":"done"});
        let waiting = page(vec![input.clone()]);
        assert_eq!(waiting["messages"][0]["status"], "done");
        assert_eq!(waiting["turns"][0]["status"], "running");
        assert_eq!(waiting["turns"][0]["runtimeStatus"], "running");

        let reply = json!({"id":"output","turnId":"current","role":"assistant","status":"done"});
        let answered = page(vec![input, reply]);
        assert_eq!(answered["turns"][0]["status"], "done");
        assert_eq!(answered["turns"][0]["runtimeStatus"], "done");
    }

    #[test]
    fn handoff_pages_keep_live_approvals_and_restart_errors_on_the_tail() {
        use wegent_claude_harness::permission::ToolApproval;
        crate::test_env::run_with_executor_home(async {
            let root = tempfile::tempdir().unwrap();
            let open = |name: &str| {
                let mut handler = super::super::tests::isolated_runtime_work_handler_for_device(
                    &root.path().join(name),
                    "desktop",
                );
                handler.store = RuntimeWorkStore::open_device(
                    root.path().join("index.json"),
                    &root.path().join("index.sqlite"),
                    true,
                );
                handler
            };
            let handler = open("owner");
            handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
            handler.store.upsert_task(RuntimeTaskLink {
                local_task_id: "task".into(),
                runtime: "acp".into(),
                workspace_path: root.path().to_string_lossy().into_owned(),
                status: "done".into(),
                runtime_handle: json!({
                    "messages":[
                        {"id":"prompt","role":"user","turnId":"old","clientUserMessageId":"original","content":"Provider input","status":"done"},
                        {"id":"reply","role":"assistant","turnId":"old","content":"Ready","status":"done"}
                    ],
                    "userMessagePresentations":[
                        {"clientUserMessageId":"original","turnId":"old","content":"Original","ensureVisible":true,"restoreContent":true}
                    ]
                }),
                ..Default::default()
            });
            let receipt = handler.handle_app_runtime_rpc(json!({
                "method":"runtime.tasks.send","payload":{
                    "address":{"deviceId":"desktop","runtime":"acp"},
                    "handoffTaskId":"task","handoffTarget":{"runtime":"claude_code"},
                    "message":"Continue","clientUserMessageId":"next",
                    "executionRequest":{"task_id":"task","subtask_id":"next","prompt":"Continue","new_session":true}
                }
            }), LocalEndpointRole::Owner).await.unwrap();
            assert_eq!(receipt["runtime"], "claude_code");
            assert_eq!(receipt["status"], "queued");
            let queued = handler
                .turn_scheduler
                .lock()
                .unwrap()
                .force_start("task")
                .unwrap();
            let request = queued.request.clone();
            let turn = request.subtask_id.clone();
            let _launch = handler
                .prepare_authorized_launch(queued, None, None, None)
                .unwrap();
            let sink = claude_turns::ShellRuntimeEventSink::new(
                handler.clone(),
                "claude_code",
                "task".into(),
                handler.active_local_execution_id("task").unwrap(),
                request,
            );
            for id in ["first", "second"] {
                let mut approval = sink.decide(id.into(), "Write".into(), json!({}));
                assert!(futures_util::poll!(&mut approval).is_pending());
                let tail = handoff_page(&handler, json!({"limit":2})).await;
                assert_eq!(tail["rangeStart"], 2);
                assert_eq!(tail["rangeEnd"], 4);
                assert_eq!(tail["beforeCursor"], "offset:2");
                assert_eq!(tail["messages"][0]["content"], "Continue");
                assert_eq!(tail["messages"][1]["messageIndex"], 3);
                assert_eq!(tail["turns"][0]["id"], turn);
                assert_eq!(tail["turns"][0]["status"], "running");
                let blocks = tail["messages"][1]["blocks"].as_array().unwrap();
                assert!(blocks.iter().any(|block| {
                    block["render_payload"]["requestId"] == id
                        && block["render_payload"]["interactionStatus"] == "pending"
                }));
                let older = handoff_page(
                    &handler,
                    json!({"limit":2,"beforeCursor":tail["beforeCursor"]}),
                )
                .await;
                assert_eq!(older["messages"][0]["content"], "Original");
                assert_eq!(older["messages"][1]["content"], "Ready");
                let prompt = handoff_page(
                    &handler,
                    json!({"limit":1,"afterCursor":older["afterCursor"]}),
                )
                .await;
                assert_eq!(prompt["messages"].as_array().unwrap().len(), 1);
                assert_eq!(prompt["hasMoreAfter"], true);
                let card = handoff_page(
                    &handler,
                    json!({"limit":1,"afterCursor":prompt["afterCursor"]}),
                )
                .await;
                assert_eq!(card["messages"][0], tail["messages"][1]);
                assert_eq!(card["hasMoreAfter"], false);
                drop(approval);
                let cleared = handoff_page(
                    &handler,
                    json!({"limit":2,"afterCursor":older["afterCursor"]}),
                )
                .await;
                assert_eq!(cleared["rangeEnd"], 3);
                assert_eq!(cleared["hasMoreAfter"], false);
            }
            // A new reader has the persisted running turn but no live approval.
            let restored = open("restored");
            assert_eq!(
                restored.store.task_overview("task").unwrap().status,
                "interrupted"
            );
            let tail = handoff_page(&restored, json!({"limit":1})).await;
            assert_eq!(tail["turns"][0]["id"], turn);
            assert_eq!(tail["turns"][0]["status"], "failed");
            let older = handoff_page(
                &restored,
                json!({"limit":2,"beforeCursor":tail["beforeCursor"]}),
            )
            .await;
            assert_eq!(older["turns"][0]["id"], "old");
            assert_eq!(older["turns"][0]["status"], "done");
        });
    }

    #[tokio::test]
    async fn bounded_claude_history_paginates_the_visible_revision_without_loading_full_task() {
        let (mut handler, _) =
            super::super::tests::isolated_runtime_work_handler("visible-claude-page");
        let root = tempfile::tempdir().unwrap();
        handler.store = RuntimeWorkStore::open_device(
            root.path().join("index.json"),
            &root.path().join("index.sqlite"),
            true,
        );
        let task = "claude-test";
        let binding = |session, turn| {
            json!({
                "runtimeTaskId": task, "agent": "ClaudeCode", "sessionId": session,
                "lastUserInput": {"turnId": turn},
            })
        };
        let mut task_link = RuntimeTaskLink::new_pending_with_runtime(
            task.into(),
            "/tmp/claude".into(),
            "Claude".into(),
            "claude_code",
        );
        task_link.runtime_handle["executorSession"] = binding("source-session", "source");
        handler.upsert_local_task(task_link);
        let message = |id, role, turn, content| json!({"id":id, "role":role, "turnId":turn, "content":content});
        for turn in ["previous", "source"] {
            handler
                .store
                .record_shell_message(
                    task,
                    turn,
                    Some(message(format!("{turn}-user"), "user", turn, "prompt")),
                    None,
                    |_| {},
                )
                .unwrap();
            handler
                .store
                .record_shell_outcome(
                    task,
                    turn,
                    message(format!("{turn}-reply"), "assistant", turn, "reply"),
                    100,
                    Some(PortableTurnStatus::Completed),
                )
                .unwrap();
        }
        let mut revised = message("replacement-user".into(), "user", "replacement", "edited");
        revised["clientUserMessageId"] = json!("replacement-client");
        handler
            .store
            .record_shell_turn_revision(
                task,
                ShellTurnRevision {
                    source_turn_id: "source",
                    source_session_id: "source-session",
                    replacement_turn_id: "replacement",
                    replacement_session: binding("replacement-session", "replacement"),
                    user: revised,
                    reply: message(
                        "replacement-reply".into(),
                        "assistant",
                        "replacement",
                        "new reply",
                    ),
                    presentation: Some(json!({
                        "clientUserMessageId":"replacement-client","ensureVisible":true,
                        "restoreContent":true,"content":"edited with presentation",
                    })),
                    timestamp: 101,
                },
            )
            .unwrap()
            .unwrap();
        let before_reads = handler.store.full_task_read_count();
        let response = handler
            .read_thread_transcript(
                json!({"taskId":task,"transcriptProtocolVersion":2,"limit":2}),
                None,
            )
            .await
            .unwrap();
        assert_eq!(handler.store.full_task_read_count(), before_reads);
        assert_eq!(response["rangeStart"], 2);
        assert_eq!(response["rangeEnd"], 4);
        assert_eq!(response["beforeCursor"], "offset:2");
        assert_eq!(
            response["messages"][0]["content"],
            "edited with presentation"
        );
        assert_eq!(response["messages"][0]["messageIndex"], 2);
        assert_eq!(response["messages"][1]["turnId"], "replacement");
        assert_eq!(response["supersededTurnIds"], json!(["source"]));
        let older = handler.read_thread_transcript(
            json!({"taskId":task,"transcriptProtocolVersion":2,"limit":2,"beforeCursor":"offset:2"}), None
        ).await.unwrap();
        assert_eq!(handler.store.full_task_read_count(), before_reads);
        assert_eq!(older["messages"][1]["turnId"], "previous");
        assert_eq!(older["rangeEnd"], 2);
        assert_eq!(older["supersededTurnIds"], json!(["source"]));
        let receipt = handler
            .store
            .portable_turn(task, "source")
            .unwrap()
            .unwrap();
        assert_eq!(receipt["status"], "completed");
        assert_eq!(receipt["text"], "reply");
        assert_eq!(
            handler
                .store
                .shell_turn_replacement(task, "source")
                .unwrap()
                .as_deref(),
            Some("replacement"),
        );
        let navigation = handler
            .read_thread_transcript(json!({"taskId":task,"navigationOnly":true}), None)
            .await
            .unwrap();
        assert_eq!(navigation["turnNavigation"][1]["cursor"], "offset:2");
        assert_eq!(
            navigation["turnNavigation"][1]["promptPreview"],
            "edited with presentation"
        );

        handler
            .store
            .record_shell_turn_revision(
                task,
                ShellTurnRevision {
                    source_turn_id: "replacement",
                    source_session_id: "replacement-session",
                    replacement_turn_id: "latest",
                    replacement_session: binding("latest-session", "latest"),
                    user: message("latest-user".into(), "user", "latest", "second edit"),
                    reply: message("latest-reply".into(), "assistant", "latest", "latest reply"),
                    presentation: None,
                    timestamp: 102,
                },
            )
            .unwrap()
            .unwrap();
        let before_reads = handler.store.full_task_read_count();
        let legacy = handler
            .read_thread_transcript(
                json!({"taskId":task,"transcriptProtocolVersion":2,"limit":2,"beforeCursor":"offset:2"}),
                None,
            )
            .await
            .unwrap();
        let ids = legacy["supersededTurnIds"].as_array().unwrap();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&json!("source")));
        assert!(ids.contains(&json!("replacement")));
        let notifications = handler
            .read_thread_transcript(
                json!({"taskId":task,"transcriptProtocolVersion":2,"limit":2,
                    "beforeCursor":"offset:2","includeFullContent":true,"interactionHistoryOnly":true}),
                None,
            )
            .await
            .unwrap();
        assert_eq!(notifications["supersededTurnIds"], json!([]));
        assert_eq!(notifications["rangeEnd"], legacy["rangeEnd"]);
        for (candidates, expected) in [
            (
                json!(["unknown", "replacement", "previous", "replacement"]),
                json!(["replacement"]),
            ),
            (json!([]), json!([])),
        ] {
            let reconciled = handler
                .read_thread_transcript(
                    json!({"taskId":task,"transcriptProtocolVersion":2,"limit":2,
                        "beforeCursor":"offset:2","reconcileSupersededTurnIds":candidates}),
                    None,
                )
                .await
                .unwrap();
            assert_eq!(reconciled["supersededTurnIds"], expected);
            assert_eq!(reconciled["messages"], legacy["messages"]);
            assert_eq!(reconciled["rangeEnd"], legacy["rangeEnd"]);
        }
        assert_eq!(handler.store.full_task_read_count(), before_reads);
    }
}
