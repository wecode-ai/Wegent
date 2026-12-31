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
            .get_task_summary(task_id)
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
        self.store.update_task_without_snapshot(task_id, |link| {
            if link.runtime != "codex"
                || link.running
                || link.status == "archived"
                || link.execution_state.is_some()
                || link.thread_id.as_deref() != thread["id"].as_str()
            {
                return;
            }
            let Some(turn) = thread["turns"]
                .as_array()
                .and_then(|turns| turns.last())
                .filter(|turn| {
                    turn["id"].as_str().is_some()
                        && turn["id"] == link.runtime_handle["lastTurnId"]
                        && turn["timelineCompleted"] == true
                })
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
            let failure = &link.runtime_handle["startupFailure"];
            if failure["subtaskId"].as_str().is_some()
                && timestamp_ms_field(failure, "createdAt").is_some()
                && timestamp_ms_field(failure, "failedAt")
                    .is_some_and(|failed_at| failed_at > completed_at)
            {
                return;
            }
            // Only the exact persisted native completion boundary repairs cold metadata.
            link.status = status.into();
            link.turn_status = Some(turn_status.into());
            link.completed_at = Some(completed_at);
            link.thread_status = "idle".into();
        });
    }

    pub(super) fn accepted_reconciliation_ids(
        &self,
        task_id: &str,
        response: &Value,
        requested: &[String],
    ) -> Option<Vec<String>> {
        let thread_id = response["threadId"].as_str()?;
        self.store
            .read_task(task_id, |link| {
                if runtime_session_id_from_link(link).as_deref() != Some(thread_id) {
                    return None;
                }
                let requested_ids = requested.iter().map(String::as_str).collect::<HashSet<_>>();
                let accepted = link.runtime_handle["userMessagePresentations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|presentation| {
                        presentation["turnId"]
                            .as_str()
                            .or_else(|| presentation["turn_id"].as_str())
                            .is_some_and(|turn_id| !turn_id.trim().is_empty())
                    })
                    .filter_map(|presentation| {
                        presentation["clientUserMessageId"]
                            .as_str()
                            .or_else(|| presentation["client_user_message_id"].as_str())
                    })
                    .filter(|id| requested_ids.contains(id))
                    .collect::<HashSet<_>>();
                Some(
                    requested
                        .iter()
                        .filter(|id| accepted.contains(id.as_str()))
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
            link.runtime == "claude_code"
                && !link.has_platform_history()
                && !link.ephemeral
                && link.status != "interrupted"
                && superseded_transcript_turn_ids(&link.runtime_handle).is_empty()
                && requested_session.is_none_or(|requested| {
                    runtime_session_id_from_link(link).as_deref() == Some(requested)
                })
        };
        if self.store.read_task(task, eligible) != Some(true)
            || self.pending_claude_approval_message(task).is_some()
        {
            return Ok(None);
        }
        let storage_error = |error: std::io::Error| {
            AppIpcError::new("runtime_storage_unavailable", error.to_string())
        };
        let window = |total| TranscriptPageWindow::new(total, limit, before, after);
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
        let link = &stored.task;
        let running = self.is_active_local_task(task);
        attach_user_message_presentations_for_page(
            &mut stored.messages,
            presentations,
            &[],
            &[],
            true,
            true,
        );
        normalize_overload_recovery_messages(&mut stored.messages, &link.runtime_handle);
        let selected = window(stored.total);
        debug_assert_eq!(selected.range, stored.range);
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

    pub(super) fn claude_cached_messages(
        &self,
        link: &RuntimeTaskLink,
        include_pending: bool,
    ) -> Vec<Value> {
        let mut messages = cached_runtime_transcript_messages(link);
        if include_pending {
            messages.extend(self.pending_claude_approval_message(&link.local_task_id));
        }
        let page_messages = messages.clone();
        attach_user_message_presentations_for_page(
            &mut messages,
            user_message_presentations(link),
            &page_messages,
            &[],
            false,
            false,
        );
        messages
    }

    pub(super) fn bounded_native_link(&self, task_id: &str) -> Option<RuntimeTaskLink> {
        self.store
            .read_task(task_id, |link| {
                (runtime_has_provider_transcript_reader(&link.runtime)
                    && !link.has_platform_history()
                    && !link.ephemeral
                    && runtime_session_id_from_link(link).is_some()
                    && !provider_transcript_is_unmaterialized(link))
                .then(|| link.list_summary())
            })
            .flatten()
    }

    pub(super) fn transcript_read_link(
        &self,
        task_id: &str,
        bounded: bool,
    ) -> (Option<RuntimeTaskLink>, bool) {
        if bounded {
            let native = self.bounded_native_link(task_id);
            if native.is_some() {
                return (native, true);
            }
        }
        (self.local_task_link(task_id), false)
    }

    pub(super) fn native_transcript_page_link(
        &self,
        task_id: &str,
        thread: &Value,
        cancellation: &Cancellation,
    ) -> Result<Option<RuntimeTaskLink>, AppIpcError> {
        self.store
            .read_task(task_id, |link| page_link(link, thread, cancellation))
            .transpose()
    }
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
    thread: &Value,
    cancellation: &Cancellation,
) -> Result<RuntimeTaskLink, AppIpcError> {
    cancellation.check()?;
    let mut page = link.list_summary();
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
    for presentation in link.runtime_handle["userMessagePresentations"]
        .as_array()
        .into_iter()
        .flatten()
    {
        cancellation.check()?;
        let turn = presentation["turnId"]
            .as_str()
            .or_else(|| presentation["turn_id"].as_str());
        let client = presentation["clientUserMessageId"]
            .as_str()
            .or_else(|| presentation["client_user_message_id"].as_str());
        if turn.is_some_and(|id| prompt_turns.contains(id))
            || client.is_some_and(|id| user_ids.contains(id))
        {
            presentations.push(presentation.clone());
        }
    }
    page.runtime_handle["userMessagePresentations"] = Value::Array(presentations);
    if link.runtime_handle["completedTranscriptThreadId"] == link.thread_id.as_deref().unwrap_or("")
    {
        let mut messages = Vec::new();
        for message in link.runtime_handle["completedTranscriptMessages"]
            .as_array()
            .into_iter()
            .flatten()
        {
            cancellation.check()?;
            if let Some(message) = overlay_message(message, &turn_ids, &item_ids, cancellation)? {
                messages.push(message);
            }
        }
        page.runtime_handle["completedTranscriptMessages"] = Value::Array(messages);
    }
    Ok(page)
}

fn overlay_message(
    message: &Value,
    turns: &HashSet<&str>,
    native: &HashSet<(&str, &str)>,
    cancellation: &Cancellation,
) -> Result<Option<Value>, AppIpcError> {
    if message["role"] != "assistant" {
        return Ok(None);
    }
    let turn = message["turnId"].as_str().unwrap_or_default();
    let mut selected = Vec::new();
    let mut owns_overlay = false;
    for item in message["runtimeItems"].as_array().into_iter().flatten() {
        cancellation.check()?;
        let overlay = is_running_runtime_command(item)
            || (turns.contains(turn)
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
