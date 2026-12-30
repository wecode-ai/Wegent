//! Model-armed, device-owned one-shot subscriptions reuse connection collection and turn delivery.
use super::*;
use crate::runtime_work::connection_host::{call_scoped, is_temporary_provider, task_scope};
use wegent_protocol::connection_events::{
    matches_event, timeout_event, wait_deadline, wait_seconds, DEFAULT_WAIT_SECONDS,
};
mod admission;
mod arm;
pub(in crate::runtime_work::handler) mod ci;
mod cloud;
mod conditions;
mod git_target;
mod goal_reconciliation;
mod guidance;
mod inquiries;
pub(in crate::runtime_work::handler) use inquiries::InquiryIntake;
mod merge_failure;
mod observations;
mod observers;
mod poll_schedule;
mod projection;
pub(in crate::runtime_work::handler) use poll_schedule::INTERVAL_MS as CONNECTION_POLL_INTERVAL_MS;
use projection::TaskProjection;
mod refresh;
mod resource_delivery;
mod session;
pub(in crate::runtime_work::handler) mod store;
mod timer;
use self::store as event_store;
type SubscriptionGuard = Option<super::super::collection::TaskSendGuard>;

pub(in crate::runtime_work::handler) const OWNER_INPUT: &str =
    "resume_event_goal_after_owner_input";

#[cfg(test)]
mod delivery_tests;
#[cfg(test)]
mod tests;

fn invalid(message: &str) -> AppIpcError {
    AppIpcError::new("invalid_event_subscription", message)
}

fn connection_event_provider_catalog(
    catalog: Value,
    provider_id: Option<&str>,
) -> Result<Value, AppIpcError> {
    let providers = catalog["items"].as_array().ok_or_else(|| {
        AppIpcError::new("unavailable", "Invalid connection event provider catalog")
    })?;
    if let Some(provider_id) = provider_id {
        let provider = providers
            .iter()
            .find(|provider| provider["id"].as_str() == Some(provider_id))
            .ok_or_else(|| AppIpcError::new("not_found", "Connection event provider not found"))?;
        return Ok(json!({"items": [provider]}));
    }

    let items: Vec<_> = providers
        .iter()
        .map(|provider| {
            json!({"id": provider["id"], "displayName": provider["displayName"],
                "resourceKinds": provider["resourceKinds"],
                "availability": {"status": provider["availability"]["status"]}})
        })
        .collect();
    // Codex exposes MCP metadata to the transcript, while the model sees structuredContent.
    Ok(json!({"items": items, "_meta": {"connectionEventProviderCatalog": catalog}}))
}

fn validate_filter(filter: &Value) -> Result<(), AppIpcError> {
    wegent_protocol::connection_events::validate_filter(filter).map_err(invalid)
}

pub(in crate::runtime_work::handler) fn goal_identity(goal: &Value) -> Value {
    json!({"objective":goal["objective"],"createdAt":goal["createdAt"],"tokenBudget":goal["tokenBudget"]})
}

fn closed_goal_wait_status(record: &Value, goal_completed: bool) -> &'static str {
    // A fast turn can complete the Goal before the event poller updates the receipt.
    if goal_completed
        && (record["native_guidance"] == "accepted" || record["reused_operation_id"].is_string())
    {
        "delivered"
    } else {
        "cancelled"
    }
}

fn mark_event_delivered(record: &mut Value, reused_operation: Option<&Value>) {
    if let Some(operation) = reused_operation {
        // Retain this subscription's operation ID for its own cloud admission and cancellation.
        record["reused_operation_id"] = operation.clone();
    }
    record["handled_events"] = handled_event_summaries(record);
    record["error_code"] = Value::Null;
    record["status"] = json!(if record["waiting_goal"].is_null() {
        "delivered"
    } else {
        "resuming_goal"
    });
}

fn event_user_message_presentation(record: &Value) -> Value {
    json!({"content":format!("{} · {}",
        record["source"]["name"].as_str().unwrap_or_default(),
        record["continuation"].as_str().unwrap_or_default()),
        "source":{"source":"connection_event","providerId":record["source"]["providerId"],"sourceName":record["source"]["name"]}})
}

fn subscription_deadline(record: &Value) -> Option<i64> {
    let activation =
        chrono::DateTime::parse_from_rfc3339(record["source"]["enabledAfter"].as_str()?).ok()?;
    wait_deadline(&record["intent"], activation.timestamp_millis())
}

fn timeout_fact(id: &str, deadline: i64) -> (Value, String) {
    deadline_fact(timeout_event(id, deadline))
}

fn deadline_fact(event: Value) -> (Value, String) {
    let key = format!(
        "{:x}",
        Sha256::digest(wegent_protocol::connection_events::canonical_json(&event))
    );
    (event, key)
}

fn local_timeout_due(record: &Value, now: i64) -> bool {
    record["status"] == "armed"
        && record["cloud_registration"].is_null()
        && record["cloud_subscription"].is_null()
        && subscription_deadline(record).is_some_and(|deadline| deadline <= now)
}

fn local_ci_wakeup(record: &Value) -> bool {
    record["pending_wakeup"] == true && local_ci_pending(record)
}

fn local_ci_pending(record: &Value) -> bool {
    record["status"] == "pending"
        && record["ci_binding"].is_string()
        && record["cloud_subscription"].is_null()
        && record["waiting_goal"].is_null()
}

fn public_subscription(record: &Value) -> Value {
    json!({"subscription_key":record["subscription_key"],"source":record["source"],
        "match":record["match"],"continuation":record["continuation"],"timeout_seconds":wait_seconds(&record["intent"]),"deadline_ms":subscription_deadline(record),"wake_reason":record["wake_reason"],
        "status":record["status"],"wait_for_event":record["wait_for_event"],"waiting_goal":!record["waiting_goal"].is_null(),
        "error_code":record["error_code"],"operation_id":record["operation_id"],
        "observed_events":record["observed_events"],"last_collected_at":record["last_collected_at"],
        "observation_id":record["observation_id"],"retry_pending":record["retry_pending"]==true,"refresh_pending":record["refresh_pending"]==true,"handled_events":record["handled_events"],"resource_events":record["resource_events"],"resource_states":record["resource_states"]})
}

fn mark_cloud_cancellation(record: &mut Value) {
    if (record["status"] == "cancelled" || ci::settlement_status(record) == Some("failed"))
        && (record["cloud_registration"].is_object() || record["cloud_subscription"].is_object())
        && record["cloud_cancel_acknowledged"] != true
    {
        record["cloud_cancel_pending"] = json!(true);
        record["cloud_refresh_pending"] = json!(false);
    }
}

fn event_can_continue_goal(record: &Value, goal: &Value) -> bool {
    record["waiting_goal"] == goal_identity(goal)
        && (goal["status"] == "blocked"
            || (goal["status"] == "active" && record["status"] == "pending"))
}

fn handled_event_summaries(record: &Value) -> Value {
    json!(record["events"].as_array().into_iter().flatten().map(|event| json!({
        "topicId":event["topicId"],"version":event["version"],"external":{
            "headSha":event["external"]["headSha"],"objectKind":event["external"]["objectKind"],
            "eventType":event["external"]["eventType"],"conclusion":event["external"]["payload"]["conclusion"],
            "status":event["external"]["payload"]["status"],
            "mergeable":event["external"]["payload"]["mergeable"],
            "mergeStateStatus":event["external"]["payload"]["mergeStateStatus"],
        },
    })).collect::<Vec<_>>())
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn append_connection_event_context(
        &self,
        task: &str,
        thread: &str,
        request: &mut ExecutionRequest,
    ) -> bool {
        // A portable Codex session can precede the local task. Unbound
        // records still belong to that thread, but a CI wait needs a live grant.
        let mut change_requests = None;
        let restricted = self
            .store
            .read_task(task, |link| {
                change_requests = link.runtime_handle["changeRequests"]
                    .as_array()
                    .map(|urls| {
                        urls.iter()
                            .filter_map(Value::as_str)
                            .filter_map(|url| canonical_pr(url).ok())
                            .collect::<Vec<_>>()
                    });
                workbench_control::delegated_ci_origin(&link.runtime_handle["origin"])
                    .then(|| link.event_identity_snapshot())
            })
            .flatten();
        let delegated = request
            .extra
            .get("origin")
            .is_some_and(workbench_control::delegated_ci_origin);
        let path = self.event_subscription_path();
        let task = task.to_owned();
        let thread = thread.to_owned();
        let snapshot = tokio::task::spawn_blocking(move || {
            let access = restricted.as_ref().map(ci::SubscriptionAccess::new);
            event_store::read(&path, event_store::Scope::AwaitingEvent(&task), |state| {
                let subscriptions = state["operations"]
                    .as_object()
                    .into_iter()
                    .flat_map(|records| records.values())
                    .filter(|record| {
                        record["session"]["engine"] == "Codex"
                            && record["session"]["id"] == thread
                            && access.as_ref().map_or_else(
                                || !delegated && record.get("ci_binding").is_none(),
                                |scope| scope.can_read(record),
                            )
                    })
                    .map(|record| {
                        let source = &record["source"];
                        json!({
                            "subscription_key": record["subscription_key"],
                            "source": {"providerId": source["providerId"], "kind": source["kind"], "id": source["id"]},
                            "status": record["status"],
                        })
                    })
                    .collect::<Vec<_>>();
                Ok(subscriptions)
            })
        })
        .await;
        let unavailable = "Waiting subscription state is unavailable. Query list_connection_event_subscriptions if needed.";
        let (value, has_waiting_context) = match snapshot {
            Ok(Ok(subscriptions)) => (
                json!(subscriptions)
                    .to_string()
                    .replace('<', "\\u003c")
                    .replace('>', "\\u003e"),
                !subscriptions.is_empty(),
            ),
            Ok(Err(error)) => {
                log_executor_event(
                    "runtime waiting subscription snapshot unavailable",
                    &[("code", error.code)],
                );
                (unavailable.to_owned(), true)
            }
            Err(_) => {
                log_executor_event("runtime waiting subscription worker failed", &[]);
                (unavailable.to_owned(), true)
            }
        };
        let has_change_requests = change_requests
            .as_ref()
            .is_some_and(|urls| !urls.is_empty());
        let key = if request.extra.contains_key("additionalContext")
            || !request.extra.contains_key("additional_context")
        {
            "additionalContext"
        } else {
            "additional_context"
        };
        if let Some(context) = request
            .extra
            .entry(key)
            .or_insert_with(|| json!({}))
            .as_object_mut()
        {
            context.insert(
                "wework.connection-events.waiting".into(),
                json!({"kind": "untrusted", "value": value}),
            );
            if let Some(urls) = change_requests {
                let value = if urls.is_empty() {
                    "[]".to_owned()
                } else {
                    format!(
                        "Change requests bound to this conversation: {}\nTo wait for a PR/MR, verify current status, then use a single merge wait for CI results and conflicts. Reuse it across head changes. If no matching wait exists, discover the exact PR/MR and call subscribe_connection_events with git_wait:merge and wait_for_event:true. Provide the exact head SHA for checks or workflow runs. After arming, recheck once and yield the turn if still waiting. Do not sleep or poll.",
                        json!(urls)
                    )
                };
                context.insert(
                    "wework.connection-events.change-requests".into(),
                    json!({"kind": "application", "value": value}),
                );
            }
        }
        has_waiting_context || has_change_requests
    }

    pub(in crate::runtime_work::handler) fn validate_resource_event_keys(
        &self,
        task: &str,
        keys: &[String],
    ) -> Result<(), AppIpcError> {
        self.load_resource_event_facts(task, keys).map(|_| ())
    }

    fn load_resource_event_facts(
        &self,
        task: &str,
        keys: &[String],
    ) -> Result<std::collections::BTreeMap<String, resource_delivery::EventFact>, AppIpcError> {
        if keys.is_empty() {
            return Ok(Default::default());
        }
        let requested = keys.iter().map(String::as_str).collect::<HashSet<_>>();
        let known = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::TaskEvents(task),
            |state| Ok(resource_delivery::event_facts(state, task, &requested)),
        )?;
        if known.len() != requested.len() {
            return Err(AppIpcError::new(
                "bad_request",
                "Resource event does not belong to this conversation's authorized observations",
            ));
        }
        Ok(known)
    }

    pub(in crate::runtime_work::handler) fn schedule_connection_event_indexes(&self) {
        let pending = match event_store::needs_preparation(&self.event_subscription_path()) {
            Ok(pending) => pending,
            Err(error) => {
                log_executor_event(
                    "runtime connection event schema check failed",
                    &[("code", error.code)],
                );
                true
            }
        };
        self.connection_event_store_preparation_pending
            .store(pending, Ordering::Release);
    }

    pub(in crate::runtime_work::handler) fn prepare_connection_event_store(&self) {
        let result = event_store::prepare_existing(&self.event_subscription_path());
        self.connection_event_store_preparation_pending
            .store(result.is_err(), Ordering::Release);
        if let Err(error) = result {
            log_executor_event(
                "runtime connection event store preparation failed",
                &[("code", error.code)],
            );
        } else if self
            .connection_event_recovery_deferred
            .swap(false, Ordering::AcqRel)
        {
            // Only a deferred admission requires another recovery pass. Missing
            // optional CI indexes alone never invalidate successful recovery.
            self.reconcile_command_recovery();
        }
    }

    fn event_subscription_path(&self) -> PathBuf {
        self.store
            .index_path()
            .with_file_name("conversation-event-subscriptions.sqlite")
    }

    async fn remove_queued_event_continuation(
        &self,
        id: &str,
        record: &Value,
    ) -> Result<(), AppIpcError> {
        if let (Some(task), Some(operation)) =
            (record["task_id"].as_str(), record["operation_id"].as_str())
        {
            if !record["ci_binding"].is_string() {
                self.remove_queued_event_turn(task, operation).await?;
                return Ok(());
            }
            if record["status"] == "cancelled" && record["ci_queue_cleaned"] == operation {
                return Ok(());
            }
            let restored = self.remove_queued_ci_command(task, id, record).await?;
            // Only acknowledge the cancelled command whose cleanup succeeded.
            let settlement = event_store::update(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", id),
                |state| {
                    let current = &mut state["operations"][id];
                    if current["status"] != "cancelled"
                        || ["task_id", "device_id", "ci_binding", "operation_id"]
                            .iter()
                            .any(|key| current[*key] != record[*key])
                    {
                        return Err(ci::projection_error());
                    }
                    current["ci_queue_cleaned"] = json!(operation);
                    Ok((restored
                        && current["ci_settlement_pending"] == true
                        && current["ci_settlement_owner"] == id)
                        .then(|| current.clone()))
                },
            )?;
            // The original settlement attempt preceded recovery of the parked
            // input. Replay its exact journal receipt now, as on restart.
            if let Some(receipt) = settlement {
                self.save_event_subscription(id, &receipt)?;
            }
        }
        Ok(())
    }

    fn subscription_id(&self, task: &str, key: &str) -> String {
        format!(
            "{:x}",
            Sha256::digest(json!([self.device_id, task, key]).to_string())
        )
    }

    fn save_event_subscription(&self, id: &str, record: &Value) -> Result<(), AppIpcError> {
        self.save_event_subscription_replacing(id, record, &[])
    }

    #[cfg(test)]
    pub(in crate::runtime_work::handler) fn save_event_subscription_for_test(
        &self,
        id: &str,
        record: &Value,
    ) -> Result<(), AppIpcError> {
        self.save_event_subscription(id, record)
    }

    #[cfg(test)]
    pub(in crate::runtime_work::handler) fn read_event_subscription_for_test(
        &self,
        id: &str,
    ) -> Result<Value, AppIpcError> {
        event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("operations", id),
            |state| Ok(state["operations"][id].clone()),
        )
    }

    fn save_event_subscription_replacing(
        &self,
        id: &str,
        record: &Value,
        superseded: &[&str],
    ) -> Result<(), AppIpcError> {
        self.persist_event_subscription(id, record, superseded, None)
    }

    fn persist_event_subscription(
        &self,
        id: &str,
        record: &Value,
        superseded: &[&str],
        queued_cancel: Option<(tokio::sync::MutexGuard<'_, ()>, Value)>,
    ) -> Result<(), AppIpcError> {
        let mut persisted = record.clone();
        let task = record["task_id"].as_str().unwrap_or_default();
        mark_cloud_cancellation(&mut persisted);
        let projection = event_store::lock_projection(task);
        let closing = if superseded.is_empty() {
            std::slice::from_ref(&id)
        } else {
            superseded
        };
        let active_ci = record["ci_binding"].is_string()
            && persisted["wait_for_event"] == true
            && matches!(
                persisted["status"].as_str(),
                Some("preparing" | "armed" | "pending")
            );
        let check_observed = record["ci_binding"].is_string()
            && (!superseded.is_empty() || ci::settlement_status(record).is_some())
            && record["ci_settlement_pending"] != true;
        if check_observed || active_ci {
            // Refresh outside SQLite's writer lock so transaction checks stay in-memory.
            self.store.read_task(task, |_| ());
        }
        let mut receipt = None;
        let scope = if superseded.is_empty() {
            event_store::Scope::Row("operations", id)
        } else {
            event_store::Scope::Replacement(
                id,
                serde_json::to_string(superseded).map_err(|_| ci::projection_error())?,
            )
        };
        let projected = event_store::update_and_project(
            &self.event_subscription_path(),
            scope,
            |transaction, state| {
                // A delayed admission cannot recreate a receipt after conversation deletion.
                if matches!(
                    persisted["status"].as_str(),
                    Some("preparing" | "armed" | "pending" | "resuming_goal" | "delivered")
                ) && state["operations"][id]["status"] != persisted["status"]
                    && merge_failure::is_merge_wait(&persisted)
                    && self.store.read_loaded_task(task, |_| ()).is_none()
                {
                    return Err(invalid("Conversation no longer exists"));
                }
                let mut delta = None;
                for old_id in superseded {
                    let old = state["operations"]
                        .get_mut(*old_id)
                        .ok_or_else(ci::projection_error)?;
                    if old["task_id"] != task
                        || old.get("ci_binding") != record.get("ci_binding")
                        || !matches!(
                            old["status"].as_str(),
                            Some("preparing" | "armed" | "pending")
                        )
                    {
                        return Err(ci::projection_error());
                    }
                    old["status"] = json!("cancelled");
                    mark_cloud_cancellation(old);
                }
                if !superseded.is_empty() && check_observed {
                    if let Some((owner, observed_seq)) =
                        self.replaced_observed_owner(task, record, superseded)?
                    {
                        let binding = record["ci_binding"]
                            .as_str()
                            .ok_or_else(ci::projection_error)?;
                        if !event_store::has_active_observed_ci_wait(
                            transaction,
                            task,
                            binding,
                            observed_seq,
                            superseded,
                        )? {
                            if let Some(waits) =
                                self.snapshot_observed_ci_waits(task, record, superseded)?
                            {
                                let old = &mut state["operations"][owner];
                                old["ci_settlement_pending"] = json!(true);
                                old["ci_settlement_owner"] = json!(owner);
                                old["ci_settlement_waits"] = waits;
                            }
                        }
                    }
                }
                if state["operations"][id]["status"] == "cancelled"
                    && record["status"] != "cancelled"
                {
                    return Err(AppIpcError::new(
                        "subscription_cancelled",
                        "The event wait was cancelled before delivery",
                    ));
                }
                if state["operations"][id]["status"] == "pending" && persisted["status"] == "armed"
                {
                    // A shared collector may capture this consumer while its task is reading health.
                    persisted = state["operations"][id].clone();
                }
                if active_ci
                    && matches!(
                        persisted["status"].as_str(),
                        Some("preparing" | "armed" | "pending")
                    )
                {
                    let previous = &state["operations"][id];
                    let binding = record["ci_binding"]
                        .as_str()
                        .ok_or_else(ci::projection_error)?;
                    if matches!(
                        previous["status"].as_str(),
                        Some("preparing" | "armed" | "pending")
                    ) {
                        persisted["ci_wait_seq"] =
                            json!(previous["ci_wait_seq"].as_u64().unwrap_or(0));
                    } else {
                        let active_max =
                            event_store::max_active_ci_wait_seq(transaction, task, binding)?;
                        let floor = self.task_ci_wait_seq_floor(task, binding)?;
                        persisted["ci_wait_seq"] = json!(active_max.max(floor).saturating_add(1));
                    }
                }
                if let Some(status) = ci::settlement_status(&persisted) {
                    // Only a transition or an unfinished receipt can settle a wait.
                    // Replaying an old cancellation must not consume a later result.
                    let previous = &state["operations"][id];
                    let binding = record["ci_binding"]
                        .as_str()
                        .ok_or_else(ci::projection_error)?;
                    let prior_status = ci::settlement_status(previous);
                    // Cloud acknowledgements can carry a pre-cleanup snapshot.
                    if ci::queue_cleanup_pending(&persisted)
                        && previous["ci_queue_cleaned"] == persisted["operation_id"]
                    {
                        persisted["ci_queue_cleaned"] = previous["ci_queue_cleaned"].clone();
                    }
                    if queued_cancel
                        .as_ref()
                        .is_some_and(|(_, expected)| previous != expected)
                    {
                        return Err(ci::projection_error());
                    }
                    if status == "cancelled"
                        && (prior_status == Some("failed")
                            || (prior_status == Some("done") && queued_cancel.is_none()))
                    {
                        return Err(invalid("A completed CI delivery cannot be cancelled"));
                    }
                    // Every interrupted projection needs recovery. Preserve the
                    // original ownership decision when replaying its receipt.
                    ci::clear_pending_settlement(&mut persisted)?;
                    let owner = if previous["ci_settlement_pending"] == true {
                        let stored = &previous["ci_settlement_owner"];
                        if stored != id && stored != false {
                            return Err(ci::projection_error());
                        }
                        if let Some(waits) = previous.get("ci_settlement_waits") {
                            persisted["ci_settlement_waits"] = waits.clone();
                        }
                        // A previous repair may have projected other cancellations
                        // in this batch. Still acknowledge each durable receipt.
                        if stored == false && status == "cancelled" && superseded.is_empty() {
                            delta = self.cancellation_projection(id, previous, record, None);
                        }
                        Some(stored.clone())
                    } else if prior_status != Some(status) {
                        let sibling = event_store::another_ci_wait(transaction, task, id, binding)?;
                        match sibling {
                            None => Some(json!(id)),
                            Some((other_id, other_seq)) if check_observed => {
                                if let Some(waits) = self.closed_observed_ci_waits_for_sibling(
                                    task, record, closing, &other_id, other_seq,
                                )? {
                                    persisted["ci_settlement_waits"] = waits;
                                    Some(json!(id))
                                } else {
                                    if status == "cancelled" && superseded.is_empty() {
                                        delta = self.cancellation_projection(
                                            id,
                                            previous,
                                            record,
                                            Some(other_id),
                                        );
                                    }
                                    Some(json!(false))
                                }
                            }
                            Some(_) => Some(json!(false)),
                        }
                    } else {
                        if status == "cancelled" && superseded.is_empty() {
                            delta = self.cancellation_projection(id, previous, record, None);
                        }
                        None
                    };
                    if let Some(owner) = owner {
                        persisted["ci_settlement_pending"] = json!(true);
                        persisted["ci_settlement_owner"] = owner;
                        receipt = Some((status, persisted.clone()));
                    }
                }
                state["operations"][id] = persisted;
                // Full projection may read all sibling waits. Defer it until
                // admission is unlocked, keeping the per-task projection lock.
                Ok(delta.or_else(|| queued_cancel.is_some().then_some(TaskProjection::Reload)))
            },
            event_store::Scope::TaskProjection(task),
            TaskProjection::Full,
        )?;
        if record["source"]["providerId"] == timer::ID {
            self.timer_schedule_changed.notify_one();
        }
        // Admission now sees the durable cancellation, even if queue cleanup is interrupted.
        drop(queued_cancel);
        if let Some(task) = record["task_id"].as_str() {
            let persisted = self.apply_task_projection(&projection, projected, id, record)?;
            drop(projection);
            if record["ci_binding"].is_string() {
                // A confirmed deletion has no local result to settle. Keep any
                // cloud cancellation independent of this local acknowledgement.
                if !persisted && !self.store.is_deleted_archived_task_id(task) {
                    return Err(ci::projection_error());
                }
                if let Some((status, expected)) = receipt {
                    if persisted
                        && expected["ci_settlement_owner"].is_string()
                        && !self.settle_delegated_ci_wait(task, &expected, status, None)?
                    {
                        // Keep the journal entry active for the maintenance pass.
                        return Ok(());
                    }
                    event_store::update(
                        &self.event_subscription_path(),
                        event_store::Scope::Row("operations", id),
                        |state| {
                            let current = &mut state["operations"][id];
                            if *current == expected {
                                ci::clear_pending_settlement(current)?;
                            }
                            Ok(())
                        },
                    )?;
                }
            }
        }
        Ok(())
    }

    pub(super) async fn control_connection_events(
        &self,
        context: &ControlContext,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        let ci_only = context.ci_only();
        if !ci_only
            && context.request.extra.contains_key("standInDelegation")
            && !workbench_control::is_scoped_connection_event_operation(operation)
        {
            return Err(ci::denied());
        }
        let listing = operation == "list_connection_event_subscriptions";
        if ci_only && !context.permits_ci(operation) {
            return Err(ci::denied());
        }
        // Authorize and arm against a single identity. Recheck that same
        // identity under the task gate after any asynchronous call.
        let task = &context.task_id;
        let identity = || {
            self.store
                .read_task(task, RuntimeTaskLink::event_identity_snapshot)
        };
        let ci_link = if ci_only {
            let link = identity().ok_or_else(ci::denied)?;
            if !listing
                && !matches!(
                    operation,
                    "subscribe_connection_events" | "cancel_connection_event_subscription"
                )
            {
                if let Some(result) =
                    Box::pin(self.ci_operation(context, &link, operation, &args)).await?
                {
                    return Ok(result);
                }
            }
            Some(link)
        } else {
            None
        };
        if operation == "validate_connection_manifest" {
            return self
                .connection_call("validateManifest", None, args["manifest"].clone())
                .await;
        }
        let scope = task_scope(&context.task_id);
        if operation == "list_connection_event_providers" {
            let provider = args["provider_id"].as_str();
            if provider == Some(timer::ID) {
                return Ok(json!({"items":[timer::provider()]}));
            }
            let mut catalog = call_scoped(
                "catalog",
                None,
                json!({"providerId":provider}),
                Some(&scope),
            )
            .await?;
            if provider.is_none() {
                if let Some(items) = catalog["items"].as_array_mut() {
                    items.push(timer::provider());
                }
            }
            return connection_event_provider_catalog(catalog, provider);
        }
        if operation == "list_connection_event_resources" {
            if args["provider_id"] == timer::ID {
                return timer::resources(&args);
            }
            let input = json!({"kind":args["kind"],"query":args["query"],"cursor":args["cursor"]});
            let resources = call_scoped(
                "listResources",
                args["provider_id"].as_str(),
                input,
                Some(&scope),
            )
            .await?;
            if let Some(link) = &ci_link {
                Box::pin(self.authorize_ci_task(context, link)).await?;
            }
            return Ok(resources);
        }
        let link = ci_link
            .or_else(identity)
            .ok_or_else(|| invalid("Conversation not found"))?;
        if operation == "start_temporary_connection" {
            self.authorize_control_target(context, &link).await?;
            return self
                .start_temporary_connection(
                    task,
                    &link.workspace_path,
                    args["package_path"].as_str().unwrap(),
                    &scope,
                )
                .await;
        }
        if !ci_only {
            self.authorize_connection_event_target(context, &link)
                .await?;
        }
        let _registration = if operation == "subscribe_connection_events" {
            Box::pin(self.prepare_comment_subscription(&link, context, &args)).await?
        } else {
            None
        };
        let gate = self.task_send_gate(&format!("connection-events:{task}"));
        let _guard = gate.lock().await;
        // Assignment and delegation can change without changing the native
        // session while another operation holds the gate.
        let mut timers_only = false;
        if ci_only && listing {
            if ci::allows_issue_timer(&link) {
                timers_only = !Box::pin(self.authorize_issue_event_listing(context, &link)).await?;
                if timers_only {
                    Box::pin(self.authorize_connection_event_target(context, &link)).await?;
                }
            } else {
                Box::pin(self.authorize_ci_task(context, &link)).await?;
            }
        } else if ci_only {
            if let Some(result) =
                Box::pin(self.ci_operation(context, &link, operation, &args)).await?
            {
                return Ok(result);
            }
        }
        if ci_only {
            if operation == "cancel_connection_event_subscription"
                || timers_only
                || (ci::allows_issue_timer(&link)
                    && operation == "subscribe_connection_events"
                    && args["source"]["providerId"] == timer::ID)
            {
                self.check_ci_identity(context, &link)?;
            } else {
                self.check_ci_caller(context, &link)?;
            }
        }
        if listing {
            let access = ci::SubscriptionAccess::new(&link);
            let binding = access.binding();
            if binding.is_some() != ci_only {
                return Err(ci::denied());
            }
            let scope = match (
                ci::allows_issue_timer(&link),
                binding.and_then(Value::as_str),
            ) {
                (true, _) if timers_only => event_store::Scope::TaskBinding(task, None),
                (true, Some(scope)) => event_store::Scope::TaskBindingWithTimers(task, scope),
                (_, scope) => event_store::Scope::TaskBinding(task, scope),
            };
            return event_store::read(&self.event_subscription_path(), scope, |state| {
                Ok(json!({"items":state["operations"]
                    .as_object()
                    .unwrap()
                    .values()
                    .filter(|record| if timers_only {
                        ci::is_issue_timer_record(record, &link)
                    } else {
                        access.can_read(record)
                    })
                    .map(public_subscription)
                    .collect::<Vec<_>>()}))
            });
        }
        let key = args["subscription_key"].as_str().unwrap();
        if key.len() > 256 {
            if operation == "subscribe_connection_events" {
                return Err(workbench_control::event_arguments::Step::Subscribe
                    .error("subscription_key", "expected at most 256 bytes"));
            }
            return Err(invalid("subscription_key exceeds 256 bytes"));
        }
        let id = self.subscription_id(task, key);
        if operation == "cancel_connection_event_subscription" {
            let preview = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| {
                    state["operations"]
                        .get(&id)
                        .cloned()
                        .ok_or_else(|| invalid("Subscription not found in this conversation"))
                },
            )?;
            if !ci::matches_task_scope(&preview, &link) {
                return Err(ci::denied());
            }
            if ci_only {
                Box::pin(self.authorize_connection_event_target(context, &link)).await?;
            }
            let goal_gate = self.task_send_gate(&format!("goal-status:{task}"));
            let goal_guard = goal_gate.lock().await;
            let mut record = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| {
                    state["operations"]
                        .get(&id)
                        .cloned()
                        .ok_or_else(|| invalid("Subscription not found in this conversation"))
                },
            )?;
            if !ci::matches_task_scope(&record, &link) {
                return Err(ci::denied());
            }
            // A pending receipt can already have started, and a delivered
            // receipt can still be queued. Order cancellation with admission.
            let queued_cancel = if record["ci_binding"].is_string()
                && record["status"] != "cancelled"
                && (record["status"] == "delivered" || !record["operation_id"].is_null())
            {
                let guard = self.turn_queue_operation.lock().await;
                if !self.can_cancel_ci_command(task, &id, &record)? {
                    return Err(invalid("This CI command can no longer be cancelled"));
                }
                Some((guard, record.clone()))
            } else {
                None
            };
            if ci_only {
                self.check_ci_identity(context, &link)?;
            }
            record["status"] = json!("cancelled");
            self.persist_event_subscription(&id, &record, &[], queued_cancel)?;
            self.remove_queued_event_continuation(&id, &record).await?;
            drop(goal_guard);
            // Local cancellation is durable even while the cloud is unavailable.
            let _ = self
                .finish_cloud_connection_cancellation(&id, &mut record)
                .await;
            self.stop_unbound_temporary_provider(&record).await?;
            // Former assignees can stop their wait, not read its observations.
            if record["ci_binding"].is_string() {
                return Ok(json!({"subscription":{"subscription_key":key,"status":"cancelled"}}));
            }
            return Ok(json!({"subscription":public_subscription(&record)}));
        }
        let filter = conditions::resolve(&args)?;
        let scope = if args["git_wait"] == "merge" {
            event_store::Scope::MergeWaits(task, &id)
        } else {
            event_store::Scope::Row("operations", &id)
        };
        let mut records = event_store::read(&self.event_subscription_path(), scope, |state| {
            Ok(state["operations"].as_object().unwrap().clone())
        })?;
        let binding = super::super::manager_event::binding(&link, &context.request);
        let successor = arm::successor_key(key, records.get(&id), binding.as_ref())?;
        let key = if let Some(next) = successor.as_deref() {
            let next_id = self.subscription_id(task, next);
            if let Some(previous) = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", &next_id),
                |state| Ok(state["operations"].get(&next_id).cloned()),
            )? {
                records.insert(next_id, previous);
            }
            next
        } else {
            key
        };
        let subscription =
            Box::pin(self.arm_event_subscription(context, &link, &records, &args, key, filter))
                .await?;
        // An idempotent arm can find a journal row committed just before a
        // failed task write. Never acknowledge it with a missing wait.
        if ci_only
            && args["source"]["providerId"] != timer::ID
            && subscription["wait_for_event"] == true
            && matches!(
                subscription["status"].as_str(),
                Some("preparing" | "armed" | "pending")
            )
        {
            // A merge wait may have reused a different key from the request.
            let key = subscription["subscription_key"]
                .as_str()
                .ok_or_else(ci::projection_error)?;
            let returned_id = self.subscription_id(task, key);
            let projected_wait = |task: &RuntimeTaskLink| {
                ci::wait_ids(task).is_some_and(|ids| ids[returned_id.as_str()] == true)
            };
            if self.store.read_loaded_task(task, projected_wait) == Some(true) {
                return Ok(json!({"subscription":subscription}));
            }
            self.check_current_ci_binding(&link)?;
            let projection = event_store::lock_projection(task);
            self.reconcile_task_projection(&projection)?;
            if self.store.read_loaded_task(task, projected_wait) != Some(true) {
                return Err(ci::projection_error());
            }
        }
        Ok(json!({"subscription":subscription}))
    }

    async fn stop_unbound_temporary_provider(&self, record: &Value) -> Result<(), AppIpcError> {
        let Some(provider) = record["source"]["providerId"]
            .as_str()
            .filter(|id| is_temporary_provider(id))
        else {
            return Ok(());
        };
        let Some((package, _)) = provider.split_once('/') else {
            return Ok(());
        };
        let Some(task) = record["task_id"].as_str() else {
            return Ok(());
        };
        let in_use = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Task(task),
            |state| {
                Ok(state["operations"]
                    .as_object()
                    .into_iter()
                    .flat_map(|items| items.values())
                    .any(|other| {
                        matches!(
                            other["status"].as_str(),
                            Some("preparing" | "armed" | "pending" | "resuming_goal")
                        ) && other["source"]["providerId"]
                            .as_str()
                            .and_then(|id| id.split_once('/'))
                            .is_some_and(|(id, _)| id == package)
                    }))
            },
        )?;
        if !in_use {
            call_scoped(
                "stopTemporary",
                Some(provider),
                Value::Null,
                Some(&task_scope(task)),
            )
            .await?;
        }
        Ok(())
    }

    async fn prepare_event_subscription(
        &self,
        id: &str,
        record: &mut Value,
    ) -> Result<(), AppIpcError> {
        if record["cloud_registration"].is_object() && record["cloud_subscription"].is_null() {
            self.register_cloud_connection_subscription(id, record)
                .await?;
        }
        if record["status"] != "preparing" {
            return Ok(());
        }
        if record["cloud_refresh_pending"] == true && record["cloud_subscription"].is_object() {
            self.submit_cloud_observation_refresh(record).await?;
            self.save_event_subscription(id, record)?;
        }
        if !record["waiting_goal"].is_null() {
            return self.prepare_event_goal_wait(id, record).await;
        }
        record["status"] = json!("armed");
        record["error_code"] = Value::Null;
        self.save_event_subscription(id, record)
    }

    #[cfg(test)]
    async fn poll_conversation_connection_events(
        &self,
        maintenance: bool,
    ) -> Result<(), AppIpcError> {
        self.poll_connection_observation_sources().await?;
        self.dispatch_conversation_connection_events(maintenance, true)
            .await
    }

    pub(in crate::runtime_work::handler) async fn dispatch_conversation_connection_events(
        &self,
        maintenance: bool,
        collect: bool,
    ) -> Result<(), AppIpcError> {
        // Run durable inquiry polling concurrently with ordinary subscription
        // dispatch so a slow DingTalk status check never delays regular events.
        let inquiries = self.poll_dingtalk_inquiries(maintenance);
        let subscriptions = self.dispatch_subscription_operations(maintenance, collect);
        let (inquiry_result, subscription_result) = tokio::join!(inquiries, subscriptions);
        inquiry_result?;
        subscription_result
    }

    // A single accepted event can occupy the conversation. Leave the remaining
    // wakeups in the journal until its next release, without reading their payloads.
    pub(in crate::runtime_work::handler) async fn dispatch_released_ci_waits(
        &self,
        task: &str,
    ) -> Result<(), AppIpcError> {
        let mut project = false;
        let result = self.release_ci_wakeups(task, &mut project).await;
        // Publish durable health changes once, even if reading a later wait failed.
        if project {
            self.reconcile_task_projection(&event_store::lock_projection(task))?;
        }
        result
    }

    async fn release_ci_wakeups(&self, task: &str, project: &mut bool) -> Result<(), AppIpcError> {
        let path = self.event_subscription_path();
        let mut after = String::new();
        while !self.is_busy_for_message_sequence(task) {
            let next = event_store::read(
                &path,
                event_store::Scope::PendingTask(task, &after),
                |state| {
                    Ok(state["operations"]
                        .as_object()
                        .unwrap()
                        .iter()
                        .next()
                        .map(|(id, record)| (id.clone(), record.clone())))
                },
            )?;
            let Some((id, record)) = next else {
                break;
            };
            if record["task_id"] != task
                || record["status"] != "pending"
                || !record["ci_binding"].is_string()
                || record["pending_wakeup"] != true
                || !record["cloud_subscription"].is_null()
            {
                return Err(invalid("Invalid local CI wakeup"));
            }
            if let Err(error) = Box::pin(self.poll_subscription(&id, record, project)).await {
                log_executor_event(
                    "Conversation event processing deferred",
                    &[("code", error.code)],
                );
            }
            after = id;
        }
        Ok(())
    }

    async fn dispatch_subscription_operations(
        &self,
        maintenance: bool,
        collect: bool,
    ) -> Result<(), AppIpcError> {
        if maintenance
            && self
                .connection_event_store_preparation_pending
                .load(Ordering::Acquire)
        {
            let handler = self.clone();
            tokio::task::spawn_blocking(move || handler.prepare_connection_event_store())
                .await
                .map_err(|error| AppIpcError::new("control_storage_failed", error.to_string()))?;
        }
        let batch =
            event_store::dispatch_batch(&self.event_subscription_path(), maintenance, collect)?;
        let mut workers = stream::iter(batch.by_task)
            .map(|(task, records)| async move {
                let mut project_observations = false;
                // A Claude binding may read the session file. Reuse it only to
                // defer this batch, never to authorize delivery after a reply.
                let question = records
                    .iter()
                    .any(|(_, row)| local_ci_pending(row))
                    .then(|| self.ci_question_snapshot(&task))
                    .flatten();
                let blocked = question
                    .as_ref()
                    .map(|link| (session::binding(link), ci::SubscriptionAccess::new(link)));
                for (id, snapshot) in records {
                    // Keep the wakeup claimable. Only defer an intact, captured
                    // wait. The normal path handles stale or revoked sessions.
                    if local_ci_pending(&snapshot)
                        && snapshot["operation_id"].is_null()
                        && snapshot["ci_settlement_pending"] != true
                        && observations::has_captured_status(&snapshot)
                        && blocked.as_ref().is_some_and(|(binding, access)| {
                            matches!(binding, Ok(current) if *current == snapshot["session"])
                                && access.can_read(&snapshot)
                        })
                    {
                        self.mark_ci_projection_if_stale(
                            &task,
                            &id,
                            &snapshot,
                            &mut project_observations,
                        );
                        continue;
                    }
                    if let Err(error) =
                        Box::pin(self.poll_subscription(&id, snapshot, &mut project_observations))
                            .await
                    {
                        log_executor_event(
                            "Conversation event processing deferred",
                            &[("code", error.code)],
                        );
                    }
                }
                if project_observations {
                    if let Err(error) =
                        self.reconcile_task_projection(&event_store::lock_projection(&task))
                    {
                        log_executor_event(
                            "Conversation event projection deferred",
                            &[("code", error.code)],
                        );
                    }
                }
            })
            .buffer_unordered(4);
        while workers.next().await.is_some() {}
        // Report the quarantined receipt only after healthy tasks have progressed.
        batch.failure.map_or(Ok(()), Err)
    }

    #[cfg(test)]
    async fn poll_conversation_subscription(
        &self,
        id: &str,
        snapshot: Value,
    ) -> Result<(), AppIpcError> {
        let task = snapshot["task_id"].as_str().unwrap().to_owned();
        let mut project_observations = false;
        self.poll_subscription(id, snapshot, &mut project_observations)
            .await?;
        if project_observations {
            self.reconcile_task_projection(&event_store::lock_projection(&task))?;
        }
        Ok(())
    }

    fn subscription_context(
        &self,
        task: &str,
        link: &RuntimeTaskLink,
    ) -> Result<ControlContext, AppIpcError> {
        let mut request = runtime_event_request_from_link(link);
        crate::runtime_work::api_context::inject_current_session(
            &mut request,
            &self.device_id,
            task,
        );
        self.event_context(&request, link)
    }

    fn ci_question_snapshot(&self, task: &str) -> Option<RuntimeTaskLink> {
        let link = self.store.read_task(task, |link| {
            (link.interaction_status.is_some() && link.status != "archived")
                .then(|| link.event_identity_snapshot())
        })??;
        // Failure must go through collection so it can cancel the invalid wait.
        (!self.archived_link_is_deleted(&link)
            && self
                .subscription_context(task, &link)
                .is_ok_and(|context| context.ci_only()))
        .then_some(link)
    }

    fn defer_busy_ci_wakeup(
        &self,
        task: &str,
        id: &str,
        record: &Value,
        project_observations: &mut bool,
    ) -> bool {
        if !local_ci_wakeup(record) || !self.is_busy_for_message_sequence(task) {
            return false;
        }
        self.mark_ci_projection_if_stale(task, id, record, project_observations);
        true
    }

    async fn poll_subscription(
        &self,
        id: &str,
        snapshot: Value,
        project_observations: &mut bool,
    ) -> Result<(), AppIpcError> {
        let settling = snapshot["ci_settlement_pending"] == true;
        let cleanup = ci::queue_cleanup_pending(&snapshot);
        let cancelling = snapshot["cloud_cancel_pending"] == true
            && (snapshot["status"] == "cancelled"
                || ci::settlement_status(&snapshot) == Some("failed"));
        let refreshing = snapshot["cloud_refresh_pending"] == true
            && matches!(
                snapshot["status"].as_str(),
                Some("preparing" | "armed" | "pending")
            );
        if snapshot["cloud_subscription"].is_object()
            && !settling
            && !cleanup
            && !cancelling
            && !refreshing
            && !matches!(
                snapshot["status"].as_str(),
                Some("preparing" | "resuming_goal")
            )
        {
            return Ok(());
        }
        if !matches!(
            snapshot["status"].as_str(),
            Some("preparing" | "armed" | "pending" | "resuming_goal")
        ) && !cancelling
            && !cleanup
            && !settling
        {
            return Ok(());
        }
        let task = snapshot["task_id"].as_str().unwrap_or_default();
        // Deferring does not consume the event. Avoid reopening the journal
        // for every busy wait. Any repair reads the latest projection once.
        if !settling
            && !cleanup
            && !cancelling
            && self.defer_busy_ci_wakeup(task, id, &snapshot, project_observations)
        {
            return Ok(());
        }
        let gate = self.task_send_gate(&format!("connection-events:{task}"));
        let mut guard = Some(gate.lock_owned().await);
        // A model may cancel or replace a subscription while collection was scheduled.
        let path = self.event_subscription_path();
        let scope = event_store::Scope::Row("operations", id);
        let mut record = if local_timeout_due(&snapshot, now_ms()) {
            event_store::update(&path, scope, |state| {
                let record = &mut state["operations"][id];
                if local_timeout_due(record, now_ms()) {
                    let deadline = subscription_deadline(record).unwrap();
                    let timer = record["source"]["providerId"] == timer::ID;
                    let (event, key) = if timer {
                        deadline_fact(
                            json!({"eventType":"timer.elapsed","subscriptionId":id,"deadlineMs":deadline,"text":"The requested delay has elapsed."}),
                        )
                    } else {
                        timeout_fact(id, deadline)
                    };
                    record["events"] = json!([event]);
                    record["resource_event_keys"] = json!([key]);
                    record["wake_reason"] = json!(if timer { "timer" } else { "timeout" });
                    record["pending_wakeup"] = json!(true);
                    record["status"] = json!("pending");
                }
                Ok(record.clone())
            })?
        } else {
            event_store::read(&path, scope, |state| Ok(state["operations"][id].clone()))?
        };
        let advanced = ["intent", "source", "waiting_goal", "task_id", "device_id"]
            .iter()
            .all(|field| record[field] == snapshot[field])
            && matches!(snapshot["status"].as_str(), Some("armed" | "pending"))
            && matches!(record["status"].as_str(), Some("armed" | "pending"));
        if record != snapshot && !advanced {
            return Ok(());
        }
        if cleanup {
            self.remove_queued_event_continuation(id, &record).await?;
            if !settling && !cancelling {
                return Ok(());
            }
            record["ci_queue_cleaned"] = record["operation_id"].clone();
        }
        if settling {
            ci::settlement_status(&record).ok_or_else(ci::projection_error)?;
            if record["status"] == "delivered"
                && !record["reused_operation_id"].is_string()
                && record["operation_id"]
                    .as_str()
                    .is_some_and(|op| self.ci_command_discarded(task, op))
            {
                self.remove_queued_ci_command(task, id, &record).await?;
                record["status"] = json!("needs_attention");
                record["delivery_rejected"] = json!(true);
                record["error_code"] = json!("ci_command_discarded");
                return self.save_event_subscription(id, &record);
            }
            // This receipt is already projected. The outstanding sibling will
            // project its own closure, including after an interrupted write.
            if !cancelling
                && record.get("ci_settlement_waits").is_some()
                && self.store.read_loaded_task(task, |link| {
                    ci::owns_result(&record, link)
                        && ci::wait_ids(link).is_some_and(|ids| ids.get(id).is_none())
                }) == Some(true)
            {
                return Ok(());
            }
            self.save_event_subscription(id, &record)?;
            if !cancelling {
                return Ok(());
            }
        }
        if local_ci_wakeup(&record) {
            // The event may have arrived or the turn started while acquiring the gate.
            if self.defer_busy_ci_wakeup(task, id, &record, project_observations) {
                return Ok(());
            }
            // Claim this wakeup together with its authorized observation or
            // cancellation. A private flag must not rewrite every sibling.
        } else if record["pending_wakeup"] == true {
            record["pending_wakeup"] = json!(false);
            self.save_event_subscription(id, &record)?;
        }
        if cancelling {
            let mut record = record;
            if let Err(error) = self
                .finish_cloud_connection_cancellation(id, &mut record)
                .await
            {
                log_executor_event(
                    "Cloud event-wait cancellation deferred",
                    &[("code", error.code)],
                );
            }
            return Ok(());
        }
        if refreshing && record["cloud_subscription"].is_object() {
            let mut record = record;
            if let Err(error) = self.submit_cloud_observation_refresh(&mut record).await {
                record["error_code"] = json!(error.code);
            }
            return self.save_event_subscription(id, &record);
        }
        self.collect_or_cancel_subscription(id, record, Some(project_observations), &mut guard)
            .await
    }

    async fn collect_or_cancel_subscription(
        &self,
        id: &str,
        record: Value,
        mut local_batch: Option<&mut bool>,
        guard: &mut SubscriptionGuard,
    ) -> Result<(), AppIpcError> {
        let cloud = local_batch.is_none();
        let local_wakeup = local_ci_wakeup(&record);
        let pending = (!cloud && local_ci_pending(&record) && record["operation_id"].is_null())
            .then(|| record.clone());
        if let Err(error) = Box::pin(self.collect_conversation_subscription(
            id,
            record,
            local_batch.as_deref_mut(),
            guard,
        ))
        .await
        {
            let mut record = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", id),
                |state| Ok(state["operations"][id].clone()),
            )?;
            if record["ci_settlement_pending"] == true {
                // Preserve the terminal outcome and its original error for maintenance.
                return Err(error);
            }
            let revoked = (record["ci_binding"].is_string()
                || record["manager_binding"].is_object())
                && matches!(
                    error.code.as_str(),
                    "permission_denied"
                        | "source_removed"
                        | "stand_in_stopped"
                        | "stand_in_role_stopped"
                        | "invalid_assignment"
                        | "issue_terminal"
                        | "role_unavailable"
                        | "native_session_changed"
                );
            if cloud && !revoked {
                return Err(error);
            }
            record["error_code"] = json!(error.code);
            if local_wakeup && local_ci_wakeup(&record) {
                record["pending_wakeup"] = json!(false);
            }
            if revoked {
                record["status"] = json!("cancelled");
            } else if let (Some(project), Some(previous)) = (local_batch, pending) {
                // A transient failure does not remove this wait. Preserve a newer
                // capture or cancellation and publish health once for this task.
                return self.stage_ci_observation(id, previous, record, project);
            }
            self.save_event_subscription(id, &record)?;
            if revoked {
                self.remove_queued_event_continuation(id, &record).await?;
                self.finish_cloud_connection_cancellation(id, &mut record)
                    .await?;
            }
        }
        Ok(())
    }

    async fn collect_conversation_subscription(
        &self,
        id: &str,
        mut record: Value,
        local_batch: Option<&mut bool>,
        subscription_guard: &mut SubscriptionGuard,
    ) -> Result<(), AppIpcError> {
        let task = record["task_id"].as_str().unwrap().to_owned();
        let observing_ci = record["ci_binding"].is_string() && record["status"] == "armed";
        let identity_only = observing_ci || local_ci_pending(&record);
        let Some(link) = self
            .store
            .read_task(&task, |link| {
                if identity_only {
                    link.event_identity_snapshot()
                } else {
                    link.shell_execution_snapshot()
                }
            })
            .filter(|link| link.status != "archived" && !self.archived_link_is_deleted(link))
        else {
            record["status"] = json!("cancelled");
            return self.save_event_subscription(id, &record);
        };
        // Tightening delegation can revoke a timer without rotating its native session.
        if record["source"]["providerId"] == timer::ID
            && self.reject_unsupported_acp_timer(id, &mut record, &link)?
        {
            return Ok(());
        }
        if let Err(error) = session::validate(&record, &link) {
            if record["ci_binding"].is_string() || error.code != "native_session_changed" {
                return Err(error);
            }
            record["status"] = json!("cancelled");
            record["error_code"] = json!(error.code);
            return self.save_event_subscription(id, &record);
        }
        if record["status"] == "resuming_goal"
            && record["native_guidance"] != "accepted"
            && !record["reused_operation_id"].is_string()
            && self.event_goal_command_unconfirmed(&record)
        {
            if let Some(operation) = record["operation_id"].as_str() {
                self.fail_event_goal_admissions(&task, &[operation])?;
            }
            return Ok(());
        }
        let context = self.subscription_context(&task, &link)?;
        if record["status"] == "preparing" {
            if record["ci_binding"].is_string() {
                Box::pin(self.authorize_ci_task(&context, &link)).await?;
            }
            self.prepare_event_subscription(id, &mut record).await?;
            if record["status"] == "cancelled" {
                return Ok(());
            }
        }
        let gate = self.task_send_gate(&format!("goal-status:{task}"));
        let guard = gate.lock().await;
        record = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("operations", id),
            |state| Ok(state["operations"][id].clone()),
        )?;
        if record["status"] == "resuming_goal" {
            drop(guard);
            return self.resume_event_goal(id, &mut record).await;
        }
        if !matches!(record["status"].as_str(), Some("armed" | "pending")) {
            return Ok(());
        }
        if !record["waiting_goal"].is_null() {
            let current = self.read_event_goal(&task).await?;
            if !event_can_continue_goal(&record, &current) {
                record["status"] = json!("cancelled");
                return self.save_event_subscription(id, &record);
            }
        }
        drop(guard);
        // A question can outlive the native turn. Publish a captured timeout
        // without consuming its wakeup or clearing a previous access error.
        let awaiting_input = link.interaction_status.is_some();
        if awaiting_input
            && local_ci_pending(&record)
            && record["operation_id"].is_null()
            && (record["wake_reason"] == "timeout" || record["pending_wakeup"] != true)
        {
            if let Some(project) = local_batch {
                self.mark_ci_projection_if_stale(&task, id, &record, project);
                return Ok(());
            }
        }
        // A retry after a temporary failure has already consumed pending_wakeup.
        // Don't clear its error on disk before authorization has succeeded.
        let claim_after_access = local_ci_pending(&record)
            && (record["pending_wakeup"] == true || record["operation_id"].is_null())
            && !awaiting_input;
        if record["source"]["providerId"] != timer::ID
            && record["wake_reason"] != "timeout"
            && record["cloud_subscription"].is_null()
            && record["operation_id"].is_null()
            && matches!(record["status"].as_str(), Some("armed" | "pending"))
        {
            let observation = self.stored_event_observation(
                record["observation_id"]
                    .as_str()
                    .ok_or_else(|| invalid("Missing observation identity"))?,
            )?;
            record = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", id),
                |state| {
                    state["operations"]
                        .get(id)
                        .cloned()
                        .ok_or_else(|| invalid("Subscription no longer exists"))
                },
            )?;
            if !matches!(record["status"].as_str(), Some("armed" | "pending")) {
                return Ok(());
            }
            let blocked_ci = awaiting_input && local_ci_pending(&record);
            let deferred =
                local_batch.filter(|_| (observing_ci && record["status"] == "armed") || blocked_ci);
            let previous = deferred.as_ref().map(|_| record.clone());
            let retained = observation["events"]
                .as_array()
                .ok_or_else(|| invalid("Missing observation events"))?;
            observations::project_observation(&mut record, &observation, retained);
            if !blocked_ci
                && record["pending_wakeup"] == true
                && (record["error_code"].is_null() || record["status"] != "armed")
            {
                record["pending_wakeup"] = json!(false);
            }
            if let (Some(project), Some(previous)) = (deferred, previous) {
                return self.stage_ci_observation(id, previous, record, project);
            }
            if !claim_after_access {
                self.save_event_subscription(id, &record)?;
            }
        }
        if record["status"] != "pending" || awaiting_input {
            return Ok(());
        }
        let ci_wait = record["ci_binding"].is_string();
        if context.ci_only() && !ci_wait {
            if !ci::is_issue_timer_record(&record, &link) {
                return Err(ci::denied());
            }
            Box::pin(self.verify_ci_runtime_user(&link)).await?;
            Box::pin(self.authorize_connection_event_target(&context, &link)).await?;
        }
        if ci_wait {
            if !context.ci_only() || !ci::bound(&record, &link) {
                return Err(ci::denied());
            }
            // A queued acknowledgement would clear the wait while the subscribing
            // turn can still report completion. Keep the event durable until idle.
            if self.is_busy_for_message_sequence(&task) {
                return Ok(());
            }
            session::validate(&record, &link)?;
            Box::pin(self.authorize_ci_task(&context, &link))
                .await
                .map_err(|error| {
                    // Only an absent authorization source is terminal. A provider
                    // lookup or a transport failure must retain its own retry policy.
                    if error.code == "not_found" {
                        AppIpcError::new(
                            "source_removed",
                            "The CI assignment is no longer available",
                        )
                    } else {
                        error
                    }
                })?;
            if self.is_busy_for_message_sequence(&task) {
                return Ok(());
            }
            if claim_after_access {
                record["pending_wakeup"] = json!(false);
                self.save_event_subscription(id, &record)?;
            }
        }
        let binding = record["manager_binding"].clone();
        let callback = if binding.is_object() {
            // Do not make cancellation wait for a device round trip. A newer
            // capture or cancellation wins even if the RPC itself failed.
            drop(subscription_guard.take());
            let result = Box::pin(self.manager_callback(&link, &binding)).await;
            *subscription_guard = Some(
                self.task_send_gate(&format!("connection-events:{task}"))
                    .lock_owned()
                    .await,
            );
            let unchanged = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", id),
                |state| Ok(state["operations"][id] == record),
            )?;
            if !unchanged {
                return Ok(());
            }
            let current = self
                .store
                .read_task(&task, RuntimeTaskLink::event_identity_snapshot)
                .ok_or_else(ci::denied)?;
            session::validate(&record, &current)?;
            Some(result?)
        } else {
            None
        };
        // Serialize the final Goal check and durable send acceptance with user
        // pause/clear actions. Events accepted first may run; a pause accepted
        // first cancels the wait and can never be overwritten by collection.
        let goal_gate = self.task_send_gate(&format!("goal-status:{task}"));
        let goal_guard = goal_gate.lock().await;
        record = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("operations", id),
            |state| Ok(state["operations"][id].clone()),
        )?;
        if record["status"] != "pending" {
            return Ok(());
        }
        if binding != record["manager_binding"] {
            return Ok(());
        }
        let waiting_goal = record["waiting_goal"].clone();
        if !waiting_goal.is_null() {
            let current = self.get_task_goal(json!({"taskId":task})).await?;
            if current["accepted"] != true {
                return Err(invalid("Cannot revalidate waiting Goal"));
            }
            if !event_can_continue_goal(&record, &current["goal"]) {
                record["status"] = json!("cancelled");
                return self.save_event_subscription(id, &record);
            }
        }
        // This transaction orders cloud cancellation/lease expiry against the
        // durable continuation intent, after local permission and Goal checks.
        self.admit_cloud_connection_delivery(id, &record).await?;
        let request_key = format!("connection-event:{id}");
        // Persist the source-to-command authority before send_message can commit
        // a durable turn. The Goal gate orders this handoff with human controls.
        record["operation_id"] = json!(super::execution::continuation_operation_id(
            &self.device_id,
            &task,
            &request_key
        ));
        self.save_event_subscription(id, &record)?;
        if self
            .steer_connection_event(id, &mut record, &link, &context)
            .await?
        {
            drop(goal_guard);
            if record["status"] == "resuming_goal" {
                self.resume_event_goal(id, &mut record).await?;
            }
            return Ok(());
        }
        let message = record["continuation"].as_str().unwrap().to_owned();
        let result = match Box::pin(self.control_continue_from_event(
            &context,
            link,
            json!({"conversation_id":workbench_control::conversation_id(&self.device_id,&task),
            "request_key":request_key,"message":message,"queue_if_busy":true,"resource_event_keys":record["resource_event_keys"],
            "user_message_presentation":event_user_message_presentation(&record)}),callback,
        ))
        .await
        {
                Ok(result) => result,
                // Payload compilation stopped before the control journal accepted a command.
                Err(error) if ci_wait && error.code == "model_configuration_required" => {
                    record["status"] = json!("needs_attention");
                    record["delivery_rejected"] = json!(true);
                    record["error_code"] = json!(error.code);
                    return self.save_event_subscription(id, &record);
                }
                Err(error) => return Err(error),
            };
        let operation = &result["operation"];
        record["operation_id"] = operation["operation_id"].clone();
        let command = &operation["result"]["commandId"];
        // The executor can finish before the control receipt is committed.
        // Only a completed result from this exact event can close that gap.
        let completed = ci_wait
            && matches!(
                operation["delivery_status"].as_str(),
                Some("pending" | "needs_attention")
            )
            && self
                .store
                .read_task(&task, |current| ci::pending_result(&record, current, true))
                == Some(true);
        if operation["delivery_status"] == "accepted" || completed {
            let reused = command.is_string() && command != &record["operation_id"];
            mark_event_delivered(&mut record, reused.then_some(command));
        } else {
            record["status"] = json!("needs_attention");
            // A transport error may have occurred after admission. Only an explicit
            // rejection proves that no native turn will settle this assignment.
            if ci_wait && operation["delivery_status"] == "rejected" {
                record["delivery_rejected"] = json!(true);
                record["error_code"] = operation["result"]["code"].clone();
            }
        }
        self.save_event_subscription(id, &record)?;
        drop(goal_guard);
        if record["status"] == "resuming_goal" {
            return self.resume_event_goal(id, &mut record).await;
        }
        if record["status"] == "delivered" {
            self.stop_unbound_temporary_provider(&record).await?;
        }
        Ok(())
    }

    fn event_goal_command_unconfirmed(&self, record: &Value) -> bool {
        let (Some(task), Some(operation)) =
            (record["task_id"].as_str(), record["operation_id"].as_str())
        else {
            return false;
        };
        let command = self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&command_journal::key(task, operation))
            .cloned();
        let Some(command) = command else {
            return false;
        };
        if command.state != command_journal::CommandState::RecoveryRequired
            || command.is_owner_abandoned()
            || command.native.is_some()
        {
            return false;
        }
        let known_native = self
            .store
            .read_task(task, |link| {
                link.runtime_handle["executionRequest"]["runtime_command_id"] == command.id
                    && link.runtime_handle["turnIdsBySubtask"][&command.turn.request.subtask_id]
                        .is_string()
            })
            .unwrap_or(false);
        !known_native && !self.is_busy_local_task(task)
    }

    async fn read_event_goal(&self, task: &str) -> Result<Value, AppIpcError> {
        let result = self.get_task_goal(json!({"taskId":task})).await?;
        if result["accepted"] != true {
            if result["error"].as_str() == Some(crate::agents::CODEX_APP_SERVER_EXECUTOR_SHUTDOWN) {
                return Err(AppIpcError::new(
                    "executor_shutdown",
                    crate::agents::CODEX_APP_SERVER_EXECUTOR_SHUTDOWN,
                ));
            }
            return Err(invalid("Cannot read the waiting Goal"));
        }
        Ok(result["goal"].clone())
    }

    async fn prepare_event_goal_wait(
        &self,
        id: &str,
        record: &mut Value,
    ) -> Result<(), AppIpcError> {
        let task = record["task_id"].as_str().unwrap();
        let current = self.read_event_goal(task).await?;
        if goal_identity(&current) != record["waiting_goal"]
            || !matches!(current["status"].as_str(), Some("active" | "blocked"))
        {
            record["status"] = json!("cancelled");
            return self.save_event_subscription(id, record);
        }
        if current["status"] == "active" {
            let result = self
                .set_task_goal(
                    json!({"taskId":task,"status":"blocked","eventGoalExpected":current}),
                )
                .await?;
            if result["accepted"] != true {
                return Err(invalid(
                    "Cannot suspend Goal continuation; wait preparation will be retried by the host",
                ));
            }
        }
        record["status"] = json!("armed");
        record["error_code"] = Value::Null;
        self.save_event_subscription(id, record)
    }

    async fn resume_event_goal(&self, id: &str, record: &mut Value) -> Result<(), AppIpcError> {
        // Queued event turns activate their own Goals at native input admission.
        if record["native_guidance"] != "accepted" && !record["reused_operation_id"].is_string() {
            return Ok(());
        }
        *record = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("operations", id),
            |state| Ok(state["operations"][id].clone()),
        )?;
        if record["status"] != "resuming_goal" {
            return Ok(());
        }
        let task = record["task_id"].as_str().unwrap();
        let current = self.read_event_goal(task).await?;
        if current["status"] == "blocked"
            && current["threadId"] == record["session"]["id"]
            && goal_identity(&current) == record["waiting_goal"]
        {
            let result = self
                .set_task_goal(
                    json!({"taskId": task, "status": "active", "eventGoalExpected": current}),
                )
                .await?;
            if result["accepted"] != true {
                return Err(invalid("Cannot resume the Goal after event guidance"));
            }
        }
        record["status"] = json!("delivered");
        self.save_event_subscription(id, record)?;
        self.stop_unbound_temporary_provider(record).await
    }

    pub(in crate::runtime_work::handler) fn cancel_connection_goal_waits(
        &self,
        task: &str,
        status: Option<&str>,
        goal: Option<&Value>,
    ) {
        if let Some(goal) = goal.filter(|goal| goal["status"] == "complete") {
            if let Err(error) = self.close_completed_goal_inquiries(task, goal) {
                log_executor_event("Goal inquiry closure failed", &[("code", error.code)]);
                self.schedule_connection_goal_reconciliation(task);
            }
        }
        let identity = goal.map(goal_identity);
        if status == Some("blocked") && identity.is_none() {
            return;
        }
        let completed_session = if status == Some("complete") && identity.is_some() {
            self.store
                .get_task(task)
                .and_then(|link| session::binding(&link).ok())
        } else {
            None
        };
        let result = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Waiting(task),
            |state| Ok(state["operations"].as_object().unwrap().clone()),
        )
        .and_then(|records| {
            for (id, mut record) in records {
                if record["task_id"] != task || record["waiting_goal"].is_null() {
                    continue;
                }
                let phase = record["status"].as_str().unwrap_or_default();
                if !matches!(phase, "preparing" | "armed" | "pending" | "resuming_goal") {
                    continue;
                }
                let replaced = identity
                    .as_ref()
                    .is_some_and(|identity| *identity != record["waiting_goal"]);
                if !replaced
                    && (status == Some("blocked")
                        || (status == Some("active")
                            && matches!(phase, "preparing" | "resuming_goal")))
                {
                    continue;
                }
                record["status"] = json!(closed_goal_wait_status(
                    &record,
                    !replaced
                        && completed_session
                            .as_ref()
                            .is_some_and(|binding| *binding == record["session"]),
                ));
                self.save_event_subscription(&id, &record)?;
            }
            Ok(())
        });
        if let Err(error) = result {
            log_executor_event(
                "Goal event-wait cancellation failed",
                &[("code", error.code)],
            );
            self.schedule_connection_goal_reconciliation(task);
        }
    }
}
