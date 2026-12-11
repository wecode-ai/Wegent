//! A delayed feedback window becomes one immutable Runtime command.
use super::*;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum FeedbackReceipt {
    Delivered,
    Queued,
    Terminal(&'static str),
    Unresolved,
}

pub(super) fn feedback_receipt(receipt: &Value) -> FeedbackReceipt {
    if !receipt["native"].is_null() {
        return FeedbackReceipt::Delivered;
    }
    match receipt["state"].as_str() {
        Some("started" | "settled") => FeedbackReceipt::Delivered,
        Some("queued" | "dispatching") => FeedbackReceipt::Queued,
        Some("failed") => FeedbackReceipt::Terminal("failed"),
        Some("cancelled") => FeedbackReceipt::Terminal("cancelled"),
        Some("abandoned") => FeedbackReceipt::Terminal("abandoned"),
        _ => FeedbackReceipt::Unresolved,
    }
}

fn passive_start_witness(
    store: &LocalTaskStore,
    record: &Value,
) -> Result<Option<bool>, AppIpcError> {
    let witnesses = admission::active_feedback_witnesses(store, record)?;
    Ok((!witnesses.is_empty()).then(|| {
        witnesses
            .iter()
            .any(|witness| witness["scope"] != "explicit")
    }))
}

/// The earliest comment closes the window. Later ordinary comments already
/// collected inside that window travel with it, even if their own delay remains.
fn feedback_windows(pending: &[Value], now: i64, delay: i64) -> Vec<Vec<Value>> {
    let mut groups = BTreeMap::<String, Vec<Value>>::new();
    for feedback in pending.iter().filter(|feedback| {
        feedback["aggregate"] == true
            && feedback["batchId"].is_null()
            && feedback["priority"]
                .as_i64()
                .is_some_and(|priority| priority <= 2)
    }) {
        let key = json!([
            feedback["taskId"],
            feedback["roleId"],
            event_source(&feedback["event"])
        ])
        .to_string();
        groups.entry(key).or_default().push(feedback.clone());
    }
    let mut windows = Vec::new();
    for (_, mut records) in groups {
        records.sort_by_key(|record| record["notBefore"].as_i64().unwrap_or(i64::MAX));
        let first = records[0]["notBefore"].as_i64().unwrap_or(i64::MAX);
        if first > now {
            continue;
        }
        records.retain(|record| {
            record["notBefore"]
                .as_i64()
                .is_some_and(|deadline| deadline <= first.saturating_add(delay))
        });
        records.sort_by_key(|record| {
            (
                record["event"]["sequence"].as_i64().unwrap_or_default(),
                record["id"].as_str().unwrap_or_default().to_owned(),
            )
        });
        windows.push(records);
    }
    windows.sort_by_key(|records| {
        records
            .iter()
            .filter_map(|record| record["notBefore"].as_i64())
            .min()
    });
    windows
}

fn batch_message(records: &[Value]) -> String {
    records
        .iter()
        .map(|record| {
            let event = &record["event"];
            format!(
                "Comment {}:\n{}",
                event["commentId"].as_str().unwrap_or_default(),
                event["body"].as_str().unwrap_or_default()
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn flush_issue_feedback_batches_for(
        &self,
        store: &LocalTaskStore,
        user: i64,
        roles: &[Value],
        pending: &[Value],
        local_only: Option<bool>,
        dispatched: &mut HashSet<String>,
    ) -> Result<(), AppIpcError> {
        let batches = store
            .pending_issue_feedback_batches(user, &self.device_id)
            .map_err(settings_error)?;
        for batch in batches.into_iter().filter(|batch| {
            local_only.is_none_or(|local| (batch["source"]["store"] == "local") == local)
        }) {
            let task = batch["taskId"].as_str().unwrap_or_default();
            if dispatched.insert(task.into()) {
                if let Err(error) = self
                    .process_issue_feedback_batch(store, user, roles, &batch)
                    .await
                {
                    log_executor_event("Issue feedback batch deferred", &[("code", error.code)]);
                }
            }
        }
        for mut records in feedback_windows(
            pending,
            chrono::Utc::now().timestamp_millis(),
            aggregation_ms(),
        ) {
            if let Some(local) = local_only {
                if (records[0]["event"]["projectStore"] == "local") != local {
                    continue;
                }
            }
            let first = &records[0];
            let task = first["taskId"].as_str().unwrap_or_default().to_owned();
            let link = self.local_task_link(&task);
            if dispatched.contains(&task)
                || self.store.is_deleted_archived_task_id(&task)
                || link.as_ref().is_some_and(|link| {
                    link.status == "archived"
                        || link.interaction_status.is_some()
                        || self.is_busy_local_task(&task)
                })
                || !roles
                    .iter()
                    .any(|role| role["id"] == first["roleId"] && role["enabled"] == true)
            {
                continue;
            }
            if link.is_none() {
                // Only a current passive Issue grant can start a conversation.
                // Explicit follows with a missing original task await recovery.
                let mut eligible = Vec::new();
                for record in records {
                    match passive_start_witness(store, &record)? {
                        Some(true) => eligible.push(record),
                        Some(false) => {}
                        None => store
                            .settle_issue_feedback(
                                record["id"].as_str().unwrap_or_default(),
                                "cancelled",
                            )
                            .map_err(settings_error)?,
                    }
                }
                records = eligible;
                if records.is_empty() {
                    continue;
                }
            }
            let canonical = link.as_ref().is_none_or(|link| {
                canonical_source(
                    &link.runtime_handle["origin"],
                    &event_source(&records[0]["event"]),
                )
            });
            let Some(batch) = store
                .claim_issue_feedback_batch(&records, canonical)
                .map_err(settings_error)?
            else {
                continue;
            };
            dispatched.insert(task);
            if let Err(error) = self
                .process_issue_feedback_batch(store, user, roles, &batch)
                .await
            {
                log_executor_event("Issue feedback batch deferred", &[("code", error.code)]);
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) async fn flush_issue_feedback_batches(
        &self,
        store: &LocalTaskStore,
        user: i64,
        roles: &[Value],
        pending: &[Value],
        dispatched: &mut HashSet<String>,
    ) -> Result<(), AppIpcError> {
        self.flush_issue_feedback_batches_for(store, user, roles, pending, None, dispatched)
            .await
    }

    fn feedback_batch_task(&self, batch: &Value) -> String {
        if let Some(task) = batch["commandTask"].as_str() {
            return task.to_owned();
        }
        let task = batch["taskId"].as_str().unwrap_or_default();
        if batch["canonical"] == true {
            let source = &batch["source"];
            let config = json!({"userId":batch["userId"],"id":batch["roleId"],"projectStore":source["store"],"projectId":source["projectId"]});
            let identity = super::super::stand_in::stand_in_issue_identity(
                &config,
                &json!({"id":source["id"]}),
            );
            if task == identity {
                if let Some(mapped) = self.store.issue_conversation(&identity) {
                    return mapped;
                }
            }
        }
        task.to_owned()
    }

    async fn process_issue_feedback_batch(
        &self,
        store: &LocalTaskStore,
        user: i64,
        roles: &[Value],
        batch: &Value,
    ) -> Result<(), AppIpcError> {
        let id = batch["id"].as_str().unwrap_or_default();
        let task = self.feedback_batch_task(batch);
        let canonical = batch["canonical"] == true;
        let command = follow_command(&task, batch, canonical);

        // Resolve an accepted command before checking current grants or busy state.
        // A crash after native start must never produce another model input.
        match self
            .command_receipt(json!({"userId":user,"taskId":task,"commandId":command}))
            .await
        {
            Ok(receipt) => {
                match feedback_receipt(&receipt) {
                    FeedbackReceipt::Delivered => {
                        if canonical {
                            for member in batch["members"].as_array().into_iter().flatten() {
                                if let Some(record) = store
                                    .issue_feedback(member.as_str().unwrap_or_default())
                                    .map_err(settings_error)?
                                {
                                    self.record_stand_in_issue_wakeup(
                                        &task,
                                        &json!({"humanAssignmentId":feedback_binding(&record)}),
                                    );
                                }
                            }
                        }
                        store
                            .finish_issue_feedback_batch(id, "delivered", &[])
                            .map_err(settings_error)?;
                    }
                    FeedbackReceipt::Terminal(_) if batch["rejected"] == true => {
                        store
                            .finish_issue_feedback_batch(id, "released", &[])
                            .map_err(settings_error)?;
                    }
                    FeedbackReceipt::Terminal(status) => {
                        store
                            .finish_issue_feedback_batch(id, status, &[])
                            .map_err(settings_error)?;
                    }
                    FeedbackReceipt::Queued | FeedbackReceipt::Unresolved => {}
                }
                return Ok(());
            }
            Err(error) if error.code != "not_found" => return Err(error),
            Err(_) if batch["rejected"] == true => {
                store
                    .finish_issue_feedback_batch(id, "released", &[])
                    .map_err(settings_error)?;
                return Ok(());
            }
            Err(_) => {}
        }

        let records = store.issue_feedback_records(id).map_err(settings_error)?;
        if records.is_empty() {
            store
                .finish_issue_feedback_batch(id, "released", &[])
                .map_err(settings_error)?;
            return Ok(());
        }
        if self.store.is_deleted_archived_task_id(&task) {
            // Unsubmitted feedback remains available for explicit recovery.
            store
                .finish_issue_feedback_batch(id, "released", &[])
                .map_err(settings_error)?;
            return Ok(());
        }
        let Some(role) = roles
            .iter()
            .find(|role| role["id"] == batch["roleId"] && role["enabled"] == true)
        else {
            return Ok(());
        };
        let link = self.local_task_link(&task);
        let origin = link
            .as_ref()
            .map(|link| &link.runtime_handle["origin"])
            .unwrap_or(&Value::Null);
        if let Some(link) = &link {
            if link.status == "archived"
                || link.interaction_status.is_some()
                || self.is_busy_local_task(&task)
            {
                return Ok(());
            }
            if !task_owner(link, user, role["id"].as_str().unwrap_or_default())
                || canonical_source(origin, &batch["source"]) != canonical
            {
                store
                    .finish_issue_feedback_batch(
                        id,
                        "released",
                        &records
                            .iter()
                            .filter_map(|record| record["id"].as_str().map(str::to_owned))
                            .collect::<Vec<_>>(),
                    )
                    .map_err(settings_error)?;
                return Ok(());
            }
        } else {
            let mut passive = canonical;
            for record in &records {
                passive &= passive_start_witness(store, record)? == Some(true);
            }
            if !passive {
                store
                    .finish_issue_feedback_batch(id, "released", &[])
                    .map_err(settings_error)?;
                return Ok(());
            }
        }

        let mut unavailable = Vec::new();
        let mut duplicates = Vec::new();
        let mut terminal = Vec::new();
        let mut unsent = Vec::new();
        // Reconcile confirmed legacy deliveries before checking current Issue
        // access so revocation cannot overwrite an already-delivered comment.
        for record in &records {
            let member = record["id"].as_str().unwrap_or_default();
            if canonical {
                match self.canonical_feedback_legacy_receipt(&task, record, link.as_ref()) {
                    Some(FeedbackReceipt::Delivered) => {
                        duplicates.push(member.to_owned());
                        continue;
                    }
                    Some(FeedbackReceipt::Terminal(status)) => {
                        terminal.push((member.to_owned(), status));
                        continue;
                    }
                    Some(FeedbackReceipt::Queued | FeedbackReceipt::Unresolved) => return Ok(()),
                    None => {}
                }
            }
            unsent.push(record);
        }
        if !duplicates.is_empty() || !terminal.is_empty() {
            store
                .finish_issue_feedback_batch(id, "released", &[])
                .map_err(settings_error)?;
            for duplicate in duplicates {
                store
                    .settle_issue_feedback(&duplicate, "delivered")
                    .map_err(settings_error)?;
            }
            for (member, status) in terminal {
                store
                    .settle_issue_feedback(&member, status)
                    .map_err(settings_error)?;
            }
            return Ok(());
        }

        let issue = match self
            .read_feedback_issue(store, user, &batch["source"])
            .await
        {
            Ok(issue) => issue,
            Err(error)
                if matches!(
                    error.code.as_str(),
                    "source_removed" | "permission_denied" | "not_found"
                ) =>
            {
                let unavailable = unsent
                    .iter()
                    .filter_map(|record| record["id"].as_str().map(str::to_owned))
                    .collect::<Vec<_>>();
                store
                    .finish_issue_feedback_batch(id, "released", &unavailable)
                    .map_err(settings_error)?;
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        let mut first_witness = None;
        let mut grants = Vec::new();
        for record in unsent {
            let witnesses = admission::active_feedback_witnesses(store, record)?;
            grants.push((record, witnesses));
        }
        let mut participant = None;
        let context = IssueFeedbackContext {
            user,
            role,
            issue: &issue,
        };
        for (record, witnesses) in grants {
            let member = record["id"].as_str().unwrap_or_default();
            match self
                .feedback_grant(store, context, origin, record, &witnesses, &mut participant)
                .await
            {
                Ok(Some(witness)) => {
                    if first_witness.is_none() {
                        first_witness = Some(witness);
                    }
                }
                Ok(None) => unavailable.push(member.to_owned()),
                Err(error) if error.code == "permission_denied" => {
                    unavailable.push(member.to_owned())
                }
                Err(error) => return Err(error),
            }
        }
        if !unavailable.is_empty() || records.iter().any(|record| record["aggregate"] != true) {
            store
                .finish_issue_feedback_batch(id, "released", &unavailable)
                .map_err(settings_error)?;
            return Ok(());
        }
        let Some(witness) = first_witness else {
            return Ok(());
        };
        let mut feedback = records[0].clone();
        feedback["id"] = batch["id"].clone();
        feedback["taskId"] = json!(task);
        feedback["members"] = batch["members"].clone();
        feedback["event"]["body"] = json!(batch_message(&records));
        // The first comment supplies the existing start/reply metadata, while
        // the immutable manifest controls admission of every comment in the prompt.
        self.deliver_issue_feedback(store, user, role, &witness, &feedback)
            .await?;
        // The delivery method may return after queue acceptance. Retain the
        // manifest and all bodies until the native receipt confirms admission.
        Ok(())
    }

    fn canonical_feedback_legacy_receipt(
        &self,
        task: &str,
        feedback: &Value,
        link: Option<&RuntimeTaskLink>,
    ) -> Option<FeedbackReceipt> {
        let binding = json!(feedback_binding(feedback));
        if link.is_some_and(|link| {
            link.runtime_handle["standInIssueWakeups"]
                .as_array()
                .is_some_and(|accepted| accepted.contains(&binding))
        }) {
            return Some(FeedbackReceipt::Delivered);
        }
        let command = follow_command(task, feedback, true);
        let commands = self
            .command_journal
            .lock()
            .expect("command journal poisoned");
        commands
            .get(&super::super::command_journal::key(task, &command))
            .map(|command| feedback_receipt(&command.receipt()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::handler::command_journal::{CommandState, RuntimeCommand};

    fn queue_feedback(store: &LocalTaskStore, task: &str, comment: &str) {
        let follow = store
            .register_issue_comment_subscription(&json!({
                "userId":7,"deviceId":"device-1","roleId":"role","taskId":task,"scope":"explicit",
                "source":{"kind":"issue","id":"issue","store":"local","projectId":"project"},
                "activation":"now","cursor":0
            }))
            .unwrap();
        assert!(store
            .queue_issue_feedback(
                &follow,
                &json!({
                    "taskId":task,"roleId":"role","event":{"commentId":comment,"body":comment,
                        "issueId":"issue","projectStore":"local","projectId":"project"},
                    "reason":"following","priority":2,"aggregate":true,"notBefore":1
                })
            )
            .unwrap());
    }

    fn insert_batch_command(
        handler: &RuntimeWorkRpcHandler,
        task: &str,
        batch: &Value,
        state: CommandState,
        abandoned: bool,
        native: bool,
    ) {
        let id = follow_command(task, batch, batch["canonical"] == true);
        let payload = json!({"taskId":task,"commandId":id,"message":"feedback",
            "executionRequest":{"task_id":task,"subtask_id":"feedback-turn","user_id":7,"prompt":"feedback"}});
        let mut request = execution_request(&payload).unwrap();
        apply_runtime_payload_metadata(&mut request, &payload);
        let turn = SpawnTurnRequest {
            claude_edit: None,
            scoped_followup: None,
            platform_command: None,
            task_kind: None,
            local_task_id: task.into(),
            runtime: "codex".into(),
            request,
            send_payload: Some(payload),
            direct_thread_id: None,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id: None,
            initial_thread_goal: None,
        };
        let mut command = RuntimeCommand::from_turn(&turn, state).unwrap().unwrap();
        if abandoned {
            command.owner_resolution = Some(json!({"decision":"abandon"}));
        }
        if native {
            command.native = Some((1, "native-thread".into(), "native-turn".into()));
        }
        handler
            .command_journal
            .lock()
            .unwrap()
            .insert(command.key(), command);
    }

    #[test]
    fn earliest_feedback_collects_its_whole_window_only() {
        let feedback = |id: &str, issue: &str, deadline: i64, sequence: i64| {
            json!({"id":id,"taskId":"task","roleId":"role","priority":1,"aggregate":true,"notBefore":deadline,
            "event":{"issueId":issue,"projectId":"project","projectStore":"cloud","sequence":sequence}})
        };
        let pending = vec![
            feedback("second", "a", 130, 2),
            feedback("first", "a", 100, 1),
            feedback("later", "a", 201, 3),
            feedback("other", "b", 100, 1),
        ];
        let windows = feedback_windows(&pending, 100, 100);
        assert_eq!(windows.len(), 2);
        assert!(windows.iter().any(|window| window
            .iter()
            .map(|record| record["id"].as_str().unwrap())
            .collect::<Vec<_>>()
            == ["first", "second"]));
        assert!(windows
            .iter()
            .any(|window| window.len() == 1 && window[0]["id"] == "other"));
    }

    #[test]
    fn terminal_batch_receipts_do_not_block_the_next_window() {
        crate::test_env::run_with_executor_home(async {
            let (mut handler, root) = super::super::super::tests::isolated_runtime_work_handler(
                "issue-feedback-terminal",
            );
            handler.backend_connection = Arc::new(Mutex::new(None));
            handler.command_journal.lock().unwrap().clear();
            let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
            let roles = [json!({"id":"role","enabled":true})];
            for (case, state, rejected, native, settlement) in [
                ("failed", Some(CommandState::Failed), false, false, "failed"),
                (
                    "cancelled",
                    Some(CommandState::Cancelled),
                    false,
                    false,
                    "cancelled",
                ),
                (
                    "abandoned",
                    Some(CommandState::RecoveryRequired),
                    false,
                    false,
                    "abandoned",
                ),
                (
                    "started",
                    Some(CommandState::Failed),
                    false,
                    true,
                    "delivered",
                ),
                (
                    "rejected",
                    Some(CommandState::Failed),
                    true,
                    false,
                    "released",
                ),
                ("missing", None, true, false, "released"),
                ("unsubmitted", None, false, false, "released"),
            ] {
                queue_feedback(&store, case, "first");
                let pending = store.pending_issue_feedback(7, "device-1").unwrap();
                let batch = store
                    .claim_issue_feedback_batch(&pending, false)
                    .unwrap()
                    .unwrap();
                let id = batch["id"].as_str().unwrap();
                assert!(store.bind_issue_feedback_batch_command(id, case).unwrap());
                if let Some(state) = state.clone() {
                    insert_batch_command(
                        &handler,
                        case,
                        &batch,
                        if native { CommandState::Queued } else { state },
                        case == "abandoned",
                        false,
                    );
                }
                if rejected {
                    store.reject_issue_feedback_batch(id).unwrap();
                }
                queue_feedback(&store, case, "next");
                handler
                    .store
                    .mark_deleted_archived_task_ids([case.to_owned()])
                    .unwrap();
                let follow_id = pending[0]["subscriptions"][0]["id"].as_str().unwrap();
                let follow = store
                    .issue_comment_subscription(follow_id)
                    .unwrap()
                    .unwrap();
                let original = store
                    .observe_deleted_issue_follow(&follow, chrono::Utc::now().timestamp_millis())
                    .unwrap()
                    .unwrap();
                let recovered_task = format!("recovered-{case}");
                let pending_batch = store.issue_feedback_batch(id).unwrap().unwrap();
                let pending_snapshot = store.pending_issue_feedback(7, "device-1").unwrap();
                let subscriptions = store.issue_comment_subscriptions(7, "device-1").unwrap();
                let error = store
                    .rebind_issue_comment_subscription(&original, &recovered_task)
                    .unwrap_err();
                assert!(error
                    .to_string()
                    .contains("Pending feedback delivery is still in progress"));
                assert_eq!(
                    store.pending_issue_feedback(7, "device-1").unwrap(),
                    pending_snapshot
                );
                assert_eq!(
                    store.issue_feedback_batch(id).unwrap().unwrap(),
                    pending_batch
                );
                assert_eq!(
                    store.issue_comment_subscriptions(7, "device-1").unwrap(),
                    subscriptions
                );
                if native {
                    handler
                        .process_issue_feedback_batch(&store, 7, &roles, &pending_batch)
                        .await
                        .unwrap();
                    assert_eq!(
                        store.issue_feedback_batch(id).unwrap().unwrap(),
                        pending_batch
                    );
                    assert!(store
                        .rebind_issue_comment_subscription(&original, &recovered_task)
                        .is_err());
                    insert_batch_command(&handler, case, &batch, state.unwrap(), false, true);
                }
                let mut dispatched = HashSet::new();
                handler
                    .flush_issue_feedback_batches(
                        &store,
                        7,
                        &roles,
                        &pending_snapshot,
                        &mut dispatched,
                    )
                    .await
                    .unwrap();
                assert!(dispatched.contains(case));
                assert_eq!(
                    store.issue_feedback_batch(id).unwrap().unwrap()["status"],
                    settlement
                );
                assert!(store
                    .pending_issue_feedback_batches(7, "device-1")
                    .unwrap()
                    .is_empty());
                let first = store
                    .issue_feedback(pending[0]["id"].as_str().unwrap())
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    first["status"],
                    if settlement == "released" {
                        "pending"
                    } else {
                        settlement
                    }
                );
                assert!(first["batchId"].is_null());
                assert_eq!(first["event"]["body"].is_string(), settlement == "released");
                let remaining = store.pending_issue_feedback(7, "device-1").unwrap();
                assert_eq!(
                    remaining.len(),
                    if settlement == "released" { 2 } else { 1 }
                );
                let windows = feedback_windows(&remaining, 1, 10);
                assert_eq!(windows.len(), 1);
                assert!(windows[0]
                    .iter()
                    .any(|record| record["event"]["commentId"] == "next"));
                let moved = store
                    .rebind_issue_comment_subscription(&original, &recovered_task)
                    .unwrap();
                assert_eq!(moved["taskId"], recovered_task);
                assert_eq!(moved["cursor"], original["cursor"]);
                assert_eq!(
                    store
                        .issue_comment_subscription(follow_id)
                        .unwrap()
                        .unwrap()["status"],
                    "transferred"
                );
                let recovered = store.pending_issue_feedback(7, "device-1").unwrap();
                assert_eq!(recovered.len(), remaining.len());
                assert!(recovered
                    .iter()
                    .all(|record| record["taskId"] == recovered_task
                        && record["batchId"].is_null()
                        && record["event"]["body"] == record["event"]["commentId"]));
                assert_eq!(
                    recovered
                        .iter()
                        .any(|record| record["event"]["commentId"] == "first"),
                    settlement == "released"
                );
                assert!(recovered
                    .iter()
                    .any(|record| record["event"]["commentId"] == "next"));
                if settlement != "released" {
                    assert_eq!(
                        store
                            .issue_feedback(first["id"].as_str().unwrap())
                            .unwrap()
                            .unwrap(),
                        first
                    );
                }
                let windows = feedback_windows(&recovered, 1, 10);
                assert_eq!(windows.len(), 1);
                let next = store
                    .claim_issue_feedback_batch(&windows[0], false)
                    .unwrap()
                    .unwrap();
                assert_ne!(next["id"], batch["id"]);
                store
                    .finish_issue_feedback_batch(next["id"].as_str().unwrap(), "delivered", &[])
                    .unwrap();
            }
            drop(store);
            drop(handler);
            fs::remove_dir_all(root).unwrap();
        });
    }

    #[test]
    fn missing_explicit_conversation_keeps_feedback_out_of_new_batches() {
        crate::test_env::run_with_executor_home(async {
            let (mut handler, root) = super::super::super::tests::isolated_runtime_work_handler(
                "issue-feedback-missing-origin",
            );
            handler.backend_connection = Arc::new(Mutex::new(None));
            handler.command_journal.lock().unwrap().clear();
            let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
            let roles = [json!({"id":"role","enabled":true})];
            queue_feedback(&store, "missing-origin", "first");
            let pending = store.pending_issue_feedback(7, "device-1").unwrap();
            // Recover a batch already claimed by the previous implementation.
            let batch = store
                .claim_issue_feedback_batch(&pending, true)
                .unwrap()
                .unwrap();
            handler
                .process_issue_feedback_batch(&store, 7, &roles, &batch)
                .await
                .unwrap();
            assert_eq!(
                store
                    .issue_feedback_batch(batch["id"].as_str().unwrap())
                    .unwrap()
                    .unwrap()["status"],
                "released"
            );
            let pending = store.pending_issue_feedback(7, "device-1").unwrap();
            let mut dispatched = HashSet::new();
            handler
                .flush_issue_feedback_batches(&store, 7, &roles, &pending, &mut dispatched)
                .await
                .unwrap();
            assert!(dispatched.is_empty());
            assert!(store
                .pending_issue_feedback_batches(7, "device-1")
                .unwrap()
                .is_empty());
            assert_eq!(
                store.pending_issue_feedback(7, "device-1").unwrap()[0]["event"]["body"],
                "first"
            );
            drop(store);
            drop(handler);
            fs::remove_dir_all(root).unwrap();
        });
    }
}
