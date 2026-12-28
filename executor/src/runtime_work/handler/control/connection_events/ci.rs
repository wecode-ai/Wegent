//! Delegated CI waits never authorize a personal operation or choose a target task.
use super::*;
use crate::runtime_work::handler::{stand_in, stand_in_role_delegation as roles};

mod access;
pub(in crate::runtime_work::handler) use access::bound;
pub(super) use access::{
    can_read_subscription, check_repository, matches_task_scope, SubscriptionAccess,
};

const GITHUB: &str = "@wegent/dsh-connection-git/github";
const GITLAB: &str = "@wegent/dsh-connection-git/gitlab";

// Initial local reservations omit the attempt. Explicit invalid values are never initial.
fn attempt(value: &Value) -> Result<u64, AppIpcError> {
    match value.get("attempt") {
        None => Ok(0),
        Some(number) => number.as_u64().ok_or_else(denied),
    }
}

pub(in crate::runtime_work::handler) fn projection_error() -> AppIpcError {
    AppIpcError::new(
        "control_storage_failed",
        "Could not persist the delegated CI wait on its task",
    )
}

pub(super) fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "CI waits require an authorized task and its delegated PR/MR or a Git resource in its workspace",
    )
}

pub(in crate::runtime_work::handler) const TIMER_EVENT_MARKER: &str =
    crate::runtime_work::util::CONNECTION_EVENT_TIMER_MARKER;

pub(super) fn allows_issue_timer(link: &RuntimeTaskLink) -> bool {
    let origin = &link.runtime_handle["origin"];
    origin["type"] == "issue_dispatch" && origin["initiatedBy"] == "stand_in"
}

pub(super) fn is_issue_timer_record(record: &Value, link: &RuntimeTaskLink) -> bool {
    allows_issue_timer(link)
        && record.get("ci_binding").is_none()
        && record["source"]["providerId"] == timer::ID
        && record["task_id"] == link.local_task_id
        && record["device_id"] == link.runtime_handle["origin"]["deviceId"]
}

pub(in crate::runtime_work::handler) fn is_ci_input(request: &ExecutionRequest) -> bool {
    let Some(origin) = request.extra.get("origin") else {
        return false;
    };
    if !request.extra.contains_key("resource_event_keys")
        || !workbench_control::delegated_ci_origin(origin)
    {
        return false;
    }
    !(origin["type"] == "issue_dispatch"
        && origin["initiatedBy"] == "stand_in"
        && request.extra.get(TIMER_EVENT_MARKER) == Some(&Value::Bool(true)))
}

// The queue and the subscription journal commit separately. Keep a
// cancellation discoverable even after its settlement receipt is consumed.
pub(super) fn queue_cleanup_pending(record: &Value) -> bool {
    record["status"] == "cancelled"
        && record["ci_binding"].is_string()
        && record["operation_id"].is_string()
        && record["ci_queue_cleaned"] != record["operation_id"]
}

pub(super) fn clear_pending_settlement(record: &mut Value) -> Result<(), AppIpcError> {
    let fields = record.as_object_mut().ok_or_else(projection_error)?;
    fields.remove("ci_settlement_pending");
    fields.remove("ci_settlement_owner");
    fields.remove("ci_settlement_waits");
    Ok(())
}

// A native turn can finish before its delivery is projected into the task.
// Keep all terminal receipts recoverable; settlement checks the completed command.
pub(super) fn settlement_status(record: &Value) -> Option<&'static str> {
    if !record["ci_binding"].is_string() {
        return None;
    }
    match record["status"].as_str()? {
        "cancelled" => Some("cancelled"),
        "delivered" => Some("done"),
        "needs_attention" if record["delivery_rejected"] == true => Some("failed"),
        _ => None,
    }
}

// Keep this proof local. A cloud snapshot alone cannot attest to a delegated attempt.
pub(super) fn binding(link: &RuntimeTaskLink) -> Option<Value> {
    let origin = &link.runtime_handle["origin"];
    if !workbench_control::delegated_ci_origin(origin) {
        return None;
    }
    // A comment can reuse an assignment and change trigger fields between turns.
    let assignment = roles::issue_coordination_scope(origin);
    let delegation = &link.runtime_handle["executionRequest"]["standInDelegation"];
    Some(json!(format!(
        "{:x}",
        Sha256::digest(wegent_protocol::connection_events::canonical_json(&json!(
            [
                assignment.as_ref().unwrap_or(origin),
                origin["backendUrl"],
                delegation["attempt"],
                delegation["followupRequestId"]
            ]
        )))
    )))
}

pub(in crate::runtime_work::handler) fn wait_ids(link: &RuntimeTaskLink) -> Option<&Value> {
    let waits = link.runtime_handle.get("delegatedCiWait")?;
    let scope = binding(link)?;
    waits
        .get(scope.as_str()?)
        .filter(|ids| ids.as_object().is_some_and(|map| !map.is_empty()))
}

pub(in crate::runtime_work::handler) fn wait_seq(link: &RuntimeTaskLink) -> Option<u64> {
    let seqs = link.runtime_handle.get("delegatedCiWaitSeq")?;
    let scope = binding(link)?;
    seqs.get(scope.as_str()?)?.as_u64()
}

pub(in crate::runtime_work::handler) fn waiting(link: &RuntimeTaskLink) -> bool {
    wait_ids(link).is_some()
}

// Admission replaces executionRequest. Keep proof of the displaced result
// without treating the first delivery itself as a completed native turn.
pub(in crate::runtime_work::handler) fn remember_wait_owner(
    link: &mut RuntimeTaskLink,
    request: &ExecutionRequest,
) {
    let handle = &link.runtime_handle;
    let result = &handle["standInResult"];
    if result["status"] != "waiting_ci" {
        return;
    }
    let command = request
        .extra
        .get("runtime_command_id")
        .and_then(Value::as_str)
        .filter(|id| {
            !id.is_empty()
                && is_ci_input(request)
                && (result["generation"]
                    == crate::runtime_work::stand_in_result::completion_generation(handle)
                    || (result["ciAdmission"] == *id
                        && handle["executionRequest"]["runtime_command_id"] == *id))
        });
    let result = &mut link.runtime_handle["standInResult"];
    if let Some(id) = command {
        result["ciAdmission"] = json!(id);
    } else if let Some(fields) = result.as_object_mut() {
        fields.remove("ciAdmission");
    }
}

// Called only after the queue has durably retired a never-started CI input.
// A later command, turn, or delegation must keep its own completion identity.
pub(in crate::runtime_work::handler) fn restore_parked_wait(
    link: &mut RuntimeTaskLink,
    operation: &str,
) -> bool {
    let handle = &link.runtime_handle;
    let result = &handle["standInResult"];
    if result["status"] != "waiting_ci"
        || result["ciAdmission"] != operation
        || handle["executionRequest"]["runtime_command_id"] != operation
        || handle["delegatedCiClosedCommand"] != operation
        || result["generation"]["nativeTurnId"] != handle["lastTurnId"]
    {
        return false;
    }
    let generation = crate::runtime_work::stand_in_result::completion_generation(handle);
    let result = &mut link.runtime_handle["standInResult"];
    result["generation"] = generation;
    if let Some(fields) = result.as_object_mut() {
        fields.remove("ciAdmission");
    }
    true
}

pub(super) fn observed_waits<'a>(
    link: &'a RuntimeTaskLink,
    record: &Value,
    closing: &[&str],
) -> Option<(&'a serde_json::Map<String, Value>, u64)> {
    if !bound(record, link) {
        return None;
    }
    let result = &link.runtime_handle["standInResult"];
    let affected = |ids: &serde_json::Map<String, Value>| {
        closing
            .iter()
            .any(|id| ids.get(*id).is_some_and(|value| *value == true))
    };
    if result["status"] == "waiting_ci"
        && result["generation"]
            == crate::runtime_work::stand_in_result::completion_generation(&link.runtime_handle)
    {
        if let Some(ids) = result["ciWaits"].as_object().filter(|ids| affected(ids)) {
            return Some((ids, result["ciWaitsSeq"].as_u64().unwrap_or(0)));
        }
    }
    // Completion can still arrive before the terminal projection commits.
    let ids = wait_ids(link)
        .and_then(Value::as_object)
        .filter(|ids| affected(ids))?;
    Some((ids, wait_seq(link).unwrap_or(0)))
}

// A retired request may already have released its keys. While it is queued,
// its immutable command input must still name this receipt's original events.
pub(in crate::runtime_work::handler) fn matches_queued_delivery(
    command: &command_journal::RuntimeCommand,
    record: &Value,
) -> bool {
    let extra = &command.turn.request.extra;
    command.is_unlaunched_ci()
        && record["operation_id"] == command.id
        && record["task_id"] == command.turn.local_task_id
        && command.turn.platform_command.is_none()
        && extra.get("runtime_command_id") == Some(&record["operation_id"])
        && extra.get("runtime_command_input").is_some_and(|input| {
            input["resourceEventKeys"]
                .as_array()
                .is_some_and(|keys| !keys.is_empty())
                && input["resourceEventKeys"] == record["resource_event_keys"]
        })
}

impl RuntimeWorkRpcHandler {
    // Recovery reads an independently persisted receipt. Derive ownership
    // from its row key before using the operation ID to retire any command.
    pub(in crate::runtime_work::handler) fn ci_delivery_operation<'a>(
        &self,
        task: &str,
        id: &str,
        record: &'a Value,
    ) -> Option<&'a str> {
        let key = record["subscription_key"].as_str()?;
        let operation = record["operation_id"].as_str()?;
        (record["device_id"] == self.device_id
            && record["task_id"] == task
            && record["ci_binding"].is_string()
            && record["reused_operation_id"].is_null()
            && record["native_guidance"].is_null()
            && self.subscription_id(task, key) == id
            && super::super::execution::continuation_operation_id(
                &self.device_id,
                task,
                &format!("connection-event:{id}"),
            ) == operation)
            .then_some(operation)
    }

    // The caller holds turn_queue_operation through the event journal commit.
    // A reused receipt, native retry or recovery never owns an unstarted turn.
    pub(super) fn can_cancel_ci_command(
        &self,
        task: &str,
        id: &str,
        record: &Value,
    ) -> Result<bool, AppIpcError> {
        if self.queue_restore_failed || self.queue_isolation.tasks.contains(task) {
            return Err(projection_error());
        }
        let Some(operation) = self.ci_delivery_operation(task, id, record) else {
            return Ok(false);
        };
        let journal = self
            .command_journal
            .lock()
            .expect("command journal poisoned");
        let Some(command) = journal.get(&command_journal::key(task, operation)) else {
            // The operation ID is durable before the send. Absence is valid
            // only while acceptance has not been confirmed.
            return Ok(matches!(
                record["status"].as_str(),
                Some("pending" | "needs_attention")
            ) && record["delivery_rejected"] != true);
        };
        Ok(!command.resource_event_keys.is_empty() && matches_queued_delivery(command, record))
    }

    pub(super) fn task_ci_wait_seq_floor(
        &self,
        task: &str,
        binding: &str,
    ) -> Result<u64, AppIpcError> {
        self.store
            .with_loaded_task(task, |link| {
                let Some(link) = link else {
                    return 0;
                };
                let projected = link.runtime_handle["delegatedCiWaitSeq"]
                    .get(binding)
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let result = link.runtime_handle["standInResult"]["ciWaitsSeq"]
                    .as_u64()
                    .unwrap_or(0);
                projected.max(result)
            })
            .ok_or_else(projection_error)
    }

    // Return `Some(ciWaits)` iff the minimum-sequence active sibling proves no
    // wait from the observed prefix remains active. Never holds `store.index`
    // across SQLite and clones `ciWaits` at most once on closure.
    pub(super) fn closed_observed_ci_waits_for_sibling(
        &self,
        task: &str,
        record: &Value,
        closing: &[&str],
        sibling_id: &str,
        sibling_seq: u64,
    ) -> Result<Option<Value>, AppIpcError> {
        self.store
            .with_loaded_task(task, |link| {
                let link = link?;
                let (waits, observed_seq) = observed_waits(link, record, closing)?;
                if sibling_seq <= observed_seq
                    || waits.get(sibling_id).is_some_and(|value| *value == true)
                {
                    return None;
                }
                Some(Value::Object(waits.clone()))
            })
            .ok_or_else(projection_error)
    }

    pub(super) fn replaced_observed_owner<'a>(
        &self,
        task: &str,
        record: &Value,
        superseded: &[&'a str],
    ) -> Result<Option<(&'a str, u64)>, AppIpcError> {
        self.store
            .with_loaded_task(task, |link| {
                let link = link?;
                let (waits, observed_seq) = observed_waits(link, record, superseded)?;
                let owner = superseded
                    .iter()
                    .rev()
                    .find(|old_id| waits.get(**old_id).is_some_and(|value| *value == true))
                    .copied()?;
                Some((owner, observed_seq))
            })
            .ok_or_else(projection_error)
    }

    pub(super) fn snapshot_observed_ci_waits(
        &self,
        task: &str,
        record: &Value,
        closing: &[&str],
    ) -> Result<Option<Value>, AppIpcError> {
        self.store
            .with_loaded_task(task, |link| {
                let link = link?;
                let (waits, _) = observed_waits(link, record, closing)?;
                Some(Value::Object(waits.clone()))
            })
            .ok_or_else(projection_error)
    }
}

pub(in crate::runtime_work::handler) fn owns_result(
    record: &Value,
    link: &RuntimeTaskLink,
) -> bool {
    let result = &link.runtime_handle["standInResult"];
    result["status"] == "waiting_ci"
        && bound(record, link)
        && (record["ci_settlement_pending"] != true
            || record["ci_settlement_owner"]
                .as_str()
                .is_some_and(|id| result["ciWaits"][id] == true)
                && record
                    .get("ci_settlement_waits")
                    .is_none_or(|waits| *waits == result["ciWaits"]))
}

pub(in crate::runtime_work::handler) fn pending_result(
    record: &Value,
    link: &RuntimeTaskLink,
    require_command: bool,
) -> bool {
    let result = &link.runtime_handle["standInResult"];
    owns_result(record, link)
        && (!require_command
            || (record["operation_id"].is_string()
                && result["generation"]["commandId"] == record["operation_id"]))
        && result["generation"]
            == crate::runtime_work::stand_in_result::completion_generation(&link.runtime_handle)
}

pub(super) fn same_scope(record: &Value, link: &RuntimeTaskLink) -> bool {
    record.get("ci_binding") == binding(link).as_ref()
}

// refresh_stand_in_confirmation can tighten confirmation on a continuation.
// No other field change, including relaxing confirmation, belongs to this wait.
fn matches_tightened_confirmation(actual: Option<&Value>, saved: Option<&Value>) -> bool {
    if actual == saved {
        return true;
    }
    let (Some(actual), Some(saved)) = (actual, saved) else {
        return false;
    };
    if actual["askBeforeAct"] != true
        || !matches!(saved.get("askBeforeAct"), None | Some(Value::Bool(false)))
        || !saved.is_object()
    {
        return false;
    }
    let mut stricter = saved.clone();
    stricter["askBeforeAct"] = json!(true);
    actual == &stricter
}

fn matches_ci_origin(request: &ExecutionRequest, saved: &Value) -> bool {
    matches_tightened_confirmation(request.extra.get("origin"), Some(saved))
}

pub(in crate::runtime_work::handler::control) fn matches_ci_delegation(
    request: &ExecutionRequest,
    saved: &Value,
) -> bool {
    matches_tightened_confirmation(
        request.extra.get("standInDelegation"),
        saved.get("standInDelegation"),
    )
}

impl RuntimeWorkRpcHandler {
    fn current_ci_identity_matches(&self, link: &RuntimeTaskLink, require_active: bool) -> bool {
        self.store
            .read_task(&link.local_task_id, |current| {
                let status_ok = if require_active {
                    // Cancelling the last CI wait leaves the conversation available
                    // for idempotent cancellation and a new explicit wait.
                    !matches!(current.status.as_str(), "archived" | "cancelled")
                        && roles::role_assignment_status(current) != "failed"
                } else {
                    current.status != "archived"
                };
                status_ok
                    && current.thread_id == link.thread_id
                    && current.runtime_handle[REPOSITORIES] == link.runtime_handle[REPOSITORIES]
                    && current.matches_event_targets(link)
                    && current.workspace_path == link.workspace_path
                    && current.runtime_workspace_roots == link.runtime_workspace_roots
                    && current.runtime_handle["origin"] == link.runtime_handle["origin"]
                    && current.runtime_handle["executionRequest"]["standInDelegation"]
                        == link.runtime_handle["executionRequest"]["standInDelegation"]
            })
            .unwrap_or(false)
    }

    pub(super) fn check_current_ci_binding(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        self.current_ci_identity_matches(link, true)
            .then_some(())
            .ok_or_else(denied)
    }

    pub(super) fn check_ci_identity(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        let saved = &link.runtime_handle;
        let user = saved["origin"]["userId"].as_i64().ok_or_else(denied)?;
        if !context.permits_ci("subscribe_connection_events")
            || context.task_id != link.local_task_id
            || context.device_id != self.device_id
            || !roles::owned_role_task(link, user, &self.device_id)
            || !matches_ci_origin(&context.request, &saved["origin"])
            || !matches_ci_delegation(&context.request, &saved["executionRequest"])
            || binding(link).is_none()
        {
            return Err(denied());
        }
        self.current_ci_identity_matches(link, false)
            .then_some(())
            .ok_or_else(denied)
    }

    pub(super) fn check_ci_caller(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        self.check_ci_identity(context, link)?;
        self.check_current_ci_binding(link)
    }

    pub(super) fn event_context(
        &self,
        request: &ExecutionRequest,
        link: &RuntimeTaskLink,
    ) -> Result<ControlContext, AppIpcError> {
        let context = ControlContext::for_connection_events(request).ok_or_else(|| {
            invalid("Conversation no longer permits connection event subscriptions")
        })?;
        if context.ci_only() {
            self.check_ci_identity(&context, link)?;
        } else {
            self.validate_connection_events_context(&context)?;
        }
        Ok(context)
    }

    pub(in crate::runtime_work::handler) async fn authorize_queued_ci(
        &self,
        task: &str,
        request: &ExecutionRequest,
        verify_issue_role: bool,
    ) -> Result<(), AppIpcError> {
        let link = self
            .store
            .read_task(task, RuntimeTaskLink::event_identity_snapshot)
            .ok_or_else(denied)?;
        if !matches_ci_origin(request, &link.runtime_handle["origin"])
            || !matches_ci_delegation(request, &link.runtime_handle["executionRequest"])
        {
            return Err(denied());
        }
        let mut execution = runtime_event_request_from_link(&link);
        crate::runtime_work::api_context::inject_current_session(
            &mut execution,
            &self.device_id,
            task,
        );
        let context = self.event_context(&execution, &link)?;
        self.authorize_ci_task_inner(&context, &link, verify_issue_role)
            .await
    }

    pub(super) async fn authorize_ci_task(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        self.authorize_ci_task_inner(context, link, true).await
    }

    async fn authorize_ci_task_inner(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
        verify_issue_role: bool,
    ) -> Result<(), AppIpcError> {
        self.check_ci_caller(context, link)?;
        let origin = &link.runtime_handle["origin"];
        let user = origin["userId"].as_i64().ok_or_else(denied)?;
        if user != 0 || self.backend_connection_snapshot()?.is_some() {
            self.verify_runtime_user(origin).await?;
        }
        self.validate_stand_in_lifecycle(&context.request, &context.task_id)?;
        if origin["type"] == "issue_dispatch" {
            if !crate::task_runtime::personal_stand_in::supports_issue_role_delegation(origin) {
                return Err(denied());
            }
            let store = self
                .issue_store_pool
                .open(&self.task_store_path)
                .map_err(stand_in::settings_error)?;
            let settings = store
                .read_personal_stand_in(user, &self.device_id)
                .map_err(stand_in::settings_error)?;
            let (issue, _) = self
                .validate_issue_task_source(&store, link, &settings, user, None)
                .await?;
            // A mention alone does not authorize an ongoing assignment wait.
            roles::validate_coordination_assignment(link, &issue)?;
        }
        // Reject a reassigned Issue before accessing its conversation. For
        // a delegated role, validate the saved grant after the cloud RPC.
        Box::pin(self.authorize_connection_event_target(context, link)).await?;
        if origin["type"] == "issue_dispatch" {
            return self.check_current_ci_binding(link);
        }
        if origin["roleDelegation"].is_object() {
            let store = self
                .issue_store_pool
                .open(&self.task_store_path)
                .map_err(stand_in::settings_error)?;
            let row = store
                .stand_in_role_request(&context.task_id, user)
                .map_err(stand_in::settings_error)?
                .ok_or_else(denied)?;
            let intent = &row["intent"];
            let settings = store
                .read_personal_stand_in(user, &self.device_id)
                .map_err(stand_in::settings_error)?;
            let enabled = crate::task_runtime::personal_stand_in::stand_in_identities(&settings)
                .into_iter()
                .any(|role| {
                    role["id"] == intent["roleId"]
                        && role["enabled"] == true
                        && (role["id"] == "@primary" || self.stand_in_role_runs_here(&role))
                });
            if !enabled
                || row["cancelRequested"] == true
                || row["cancelGroup"] == true
                || !row["terminalError"].is_null()
                || !row["resultReceipt"].is_null()
                || !intent["targetDevice"]
                    .as_str()
                    .is_some_and(|target| self.stand_in_device_runs_here(target))
                || !(if intent["sourceRoute"].is_null() {
                    intent["sourceDevice"] == self.device_id
                        && roles::role_intent_matches_link(link, intent)
                } else {
                    roles::remote_role_intent_matches_link(link, intent)
                })
                || attempt(&row)?
                    != attempt(&link.runtime_handle["executionRequest"]["standInDelegation"])?
                || intent["followupRequestId"]
                    != link.runtime_handle["executionRequest"]["standInDelegation"]
                        ["followupRequestId"]
            {
                return Err(denied());
            }
            if verify_issue_role && intent.get(roles::ISSUE_GRANT).is_some() {
                self.verify_saved_issue_role_for_ci(&context.task_id)
                    .await?;
            }
        } else if link.runtime_handle["executionRequest"]["standInDelegation"]["sourceMessageId"]
            .is_string()
        {
            self.source_task_parent(link)?;
        } else {
            let parent = origin["sourceTaskId"].as_str().ok_or_else(denied)?;
            if !self
                .store
                .read_task(parent, |source| {
                    roles::owned_role_task(source, user, &self.device_id)
                        && !matches!(source.status.as_str(), "archived" | "cancelled")
                        && source.runtime_handle["origin"]["type"] == "stand_in_identity"
                })
                .is_some_and(|ok| ok)
            {
                return Err(denied());
            }
        }
        self.check_current_ci_binding(link)
    }

    // A terminal journal write may have committed before its task projection.
    // Do not let a later turn inherit a closed wait from that stale task.
    pub(in crate::runtime_work::handler) fn reconcile_ci_before_launch(
        &self,
        task: &str,
    ) -> Result<(), AppIpcError> {
        if self.store.read_loaded_task(task, waiting) != Some(true) {
            return Ok(());
        }
        let projection = event_store::lock_projection(task);
        let path = self.event_subscription_path();
        if event_store::has_pending_ci_settlement(&path, task)? {
            self.reconcile_task_projection(&projection)?;
        }
        Ok(())
    }

    pub(in crate::runtime_work::handler) async fn cancel_role_ci_waits(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        let task = &link.local_task_id;
        let scope = binding(link).ok_or_else(denied)?;
        let gate = self.task_send_gate(&format!("connection-events:{task}"));
        let _guard = gate.lock().await;
        let mut cancelled = Vec::new();
        {
            // A late async question can outlive the turn. Serialize an explicit
            // role stop with the owner's reply, without nesting a blocking lock.
            let stop_guard =
                if link.interaction_status.as_deref() == Some(INTERACTION_AWAITING_USER_REPLY) {
                    let guard = self.task_send_gate(task).try_lock_owned().map_err(|_| {
                        AppIpcError::new(
                            "task_busy",
                            "Role conversation is processing another message",
                        )
                    })?;
                    self.check_role_stop_attempt(task, Some(roles::role_attempt(link)))?;
                    self.check_current_ci_binding(link)?;
                    Some(guard)
                } else {
                    None
                };
            let projection = event_store::lock_projection(task);
            let mut committed = None;
            let projected = event_store::update_and_read(
                &self.event_subscription_path(),
                event_store::Scope::ActiveTaskWaits(task),
                |_, state| {
                    for (id, record) in state["operations"].as_object_mut().ok_or_else(denied)? {
                        if record["ci_settlement_pending"] == true {
                            // Never replace a committed result with a synthetic cancellation.
                            let first = record["status"] == "delivered"
                                && !record["reused_operation_id"].is_string();
                            if record["ci_settlement_owner"].is_string()
                                && pending_result(record, link, first)
                            {
                                let status =
                                    settlement_status(record).ok_or_else(projection_error)?;
                                if committed.replace((record.clone(), status)).is_some() {
                                    return Err(projection_error());
                                }
                            }
                        } else if record["ci_binding"] == scope
                            && record["device_id"] == self.device_id
                            && matches!(
                                record["status"].as_str(),
                                Some("preparing" | "armed" | "pending")
                            )
                        {
                            record["status"] = json!("cancelled");
                            mark_cloud_cancellation(record);
                            // The send can commit a queue entry before its receipt.
                            // Only those entries need the original delivery identity.
                            if queue_cleanup_pending(record) {
                                cancelled.push((id.clone(), record.clone()));
                            }
                        }
                    }
                    Ok(())
                },
                event_store::Scope::TaskProjection(task),
            )?;
            if !self.project_task_connection_subscriptions(&projection, projected) {
                return Err(projection_error());
            }
            drop(projection);
            // The journal may have committed before an earlier task write failed.
            let (receipt, status) = committed.unwrap_or_else(|| {
                (
                    json!({"task_id":task, "device_id":self.device_id, "ci_binding":scope}),
                    "cancelled",
                )
            });
            let stopping = stop_guard
                .as_ref()
                .map(|_| &link.runtime_handle["standInResult"]["generation"]);
            if !self.settle_delegated_ci_wait(task, &receipt, status, stopping)? {
                return Err(projection_error());
            }
        }
        for (id, record) in cancelled {
            self.remove_queued_event_continuation(&id, &record).await?;
        }
        Ok(())
    }

    pub(super) async fn verify_ci_runtime_user(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        let user = link.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(denied)?;
        if user != 0 || self.backend_connection_snapshot()?.is_some() {
            self.verify_runtime_user(&link.runtime_handle["origin"])
                .await?;
        }
        Ok(())
    }

    // A valid Issue conversation retains its timer capability when Git access is revoked.
    // Identity and account checks still apply, and storage/transport failures must propagate.
    pub(super) async fn authorize_issue_event_listing(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
    ) -> Result<bool, AppIpcError> {
        match Box::pin(self.authorize_ci_task(context, link)).await {
            Ok(()) => Ok(true),
            Err(error)
                if matches!(
                    error.code.as_str(),
                    "permission_denied"
                        | "source_removed"
                        | "stand_in_stopped"
                        | "stand_in_role_stopped"
                        | "invalid_assignment"
                        | "issue_terminal"
                        | "role_unavailable"
                ) =>
            {
                self.check_ci_identity(context, link)?;
                self.verify_ci_runtime_user(link).await?;
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    async fn issue_timer_operation(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
        operation: &str,
        args: &Value,
    ) -> Result<Option<Option<Value>>, AppIpcError> {
        match operation {
            "list_connection_event_providers" if args["provider_id"] == timer::ID => {
                self.check_ci_identity(context, link)?;
                self.verify_ci_runtime_user(link).await?;
                Ok(Some(Some(json!({"items":[timer::provider()]}))))
            }
            "list_connection_event_providers" if args["provider_id"].is_null() => {
                let mut items = Vec::new();
                if Box::pin(self.authorize_issue_event_listing(context, link)).await? {
                    let mut catalog = call_scoped(
                        "catalog",
                        None,
                        json!({"providerId":null}),
                        Some(&task_scope(&context.task_id)),
                    )
                    .await?;
                    if let Some(list) = catalog["items"].as_array_mut() {
                        list.retain(|item| matches!(item["id"].as_str(), Some(GITHUB | GITLAB)));
                        items.append(list);
                    }
                }
                items.push(timer::provider());
                Ok(Some(Some(connection_event_provider_catalog(
                    json!({"items":items}),
                    None,
                )?)))
            }
            "list_connection_event_resources" if args["provider_id"] == timer::ID => {
                self.check_ci_identity(context, link)?;
                self.verify_ci_runtime_user(link).await?;
                Ok(Some(Some(timer::resources(args)?)))
            }
            "subscribe_connection_events" if args["source"]["providerId"] == timer::ID => {
                self.check_ci_identity(context, link)?;
                self.verify_ci_runtime_user(link).await?;
                if args.get("git_wait").is_some() {
                    return Err(denied());
                }
                Box::pin(self.authorize_connection_event_target(context, link)).await?;
                Ok(Some(None))
            }
            _ => Ok(None),
        }
    }

    pub(super) async fn ci_operation(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
        operation: &str,
        args: &Value,
    ) -> Result<Option<Value>, AppIpcError> {
        if operation == "cancel_connection_event_subscription" {
            // An owner may stop a bound wait even after the underlying Issue closes
            // or the last native turn ended in failed/cancelled state.
            self.check_ci_identity(context, link)?;
            self.verify_ci_runtime_user(link).await?;
            return Ok(None);
        }
        if allows_issue_timer(link) {
            if let Some(outcome) =
                Box::pin(self.issue_timer_operation(context, link, operation, args)).await?
            {
                return Ok(outcome);
            }
        }
        Box::pin(self.authorize_ci_task(context, link)).await?;
        match operation {
            "list_connection_event_providers" => {
                let provider = args["provider_id"].as_str();
                if provider.is_some_and(|id| !matches!(id, GITHUB | GITLAB)) {
                    return Err(denied());
                }
                let mut catalog = call_scoped(
                    "catalog",
                    None,
                    json!({"providerId":provider}),
                    Some(&task_scope(&context.task_id)),
                )
                .await?;
                catalog["items"]
                    .as_array_mut()
                    .ok_or_else(denied)?
                    .retain(|item| matches!(item["id"].as_str(), Some(GITHUB | GITLAB)));
                Ok(Some(connection_event_provider_catalog(catalog, provider)?))
            }
            "list_connection_event_resources" => {
                if args["kind"] != "repository" || args.get("cursor").is_some() {
                    return Err(denied());
                }
                let query: Value = serde_json::from_str(args["query"].as_str().ok_or_else(denied)?)
                    .map_err(|_| denied())?;
                if query.as_object().is_none_or(|fields| fields.len() != 3) {
                    return Err(denied());
                }
                let source = json!({"providerId":args["provider_id"], "profile":json!([query["instance"]]).to_string(),
                    "name":query["repository"],"kind":"repository","monitoredObjects":query["monitoredObjects"]});
                check_repository(link, &source)?;
                self.check_current_ci_binding(link)?;
                Ok(None)
            }
            "subscribe_connection_events" => {
                if args.get("git_wait").is_none() || args["wait_for_event"] != true {
                    return Err(denied());
                }
                let source = &args["source"];
                check_repository(link, source)?;
                self.check_current_ci_binding(link)?;
                Ok(None)
            }
            _ => Err(denied()),
        }
    }
}

pub(super) async fn verify_discovery(task: &str, source: &Value) -> Result<(), AppIpcError> {
    let profile: Value = serde_json::from_str(source["profile"].as_str().ok_or_else(denied)?)
        .map_err(|_| denied())?;
    let query = json!({"instance":profile[0],"repository":source["name"],"monitoredObjects":source["monitoredObjects"]});
    let discovered = call_scoped(
        "listResources",
        source["providerId"].as_str(),
        json!({"kind":"repository","query":query.to_string(),"cursor":null}),
        Some(&task_scope(task)),
    )
    .await?;
    if discovered["items"]
        .as_array()
        .is_none_or(|items| items.as_slice() != std::slice::from_ref(source))
    {
        return Err(denied());
    }

    Ok(())
}

// Explicit scope belongs to the admitted branch, never to URLs in the brief.
pub(in crate::runtime_work::handler) const TARGET: &str = "ciChangeRequest";

pub(in crate::runtime_work::handler) fn canonical_target(
    input: &Value,
) -> Result<String, AppIpcError> {
    let invalid = || invalid("ciChangeRequest requires one HTTPS GitHub PR or GitLab MR URL");
    let raw = input
        .as_str()
        .filter(|s| s.len() <= 2048)
        .ok_or_else(invalid)?;
    let url = change_request_url(raw)?;
    let github = url.host_str() == Some("github.com");
    let route = if github {
        "/pull/"
    } else {
        "/-/merge_requests/"
    };
    let (repo, number) = url
        .path()
        .trim_end_matches('/')
        .strip_prefix('/')
        .and_then(|path| path.rsplit_once(route))
        .ok_or_else(invalid)?;
    if (github && url.port().is_some())
        || !conditions::valid_repository(repo, github)
        || !number.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid());
    }
    // The connector accepts only safe integer IDs and returns the server's repository spelling.
    let number = number.parse::<u64>().map_err(|_| invalid())?;
    if !(1..=9_007_199_254_740_991).contains(&number) {
        return Err(invalid());
    }
    let mut target = format!(
        "{}/{repo}{route}{number}",
        url.origin().ascii_serialization()
    );
    if github {
        // Keep retries idempotent even when a GitHub URL uses different casing.
        target.make_ascii_lowercase();
    }
    Ok(target)
}

// Capture only canonical repository fingerprints before the first model turn.
// A later workspace edit cannot grant another account or repository.
pub(in crate::runtime_work::handler) const REPOSITORIES: &str = "delegatedCiRepositories";

fn repository_key(instance: &str, repo: &str) -> String {
    let mut identity = format!("{instance}\0{repo}");
    if instance == "https://github.com" {
        identity.make_ascii_lowercase();
    }
    format!("{:x}", Sha256::digest(identity))
}

fn remote_key(remote: &str) -> Option<String> {
    let url = if let Some(rest) = remote.strip_prefix("git@") {
        let (host, path) = rest.split_once(':')?;
        url::Url::parse(&format!("https://{host}/{path}")).ok()?
    } else {
        url::Url::parse(remote).ok()?
    };
    if !matches!(url.scheme(), "https" | "ssh") || url.query().is_some() || url.fragment().is_some()
    {
        return None;
    }
    let mut instance = format!("https://{}", url.host()?);
    // An SSH transport port does not identify the HTTPS API endpoint.
    if url.scheme() == "https" {
        if let Some(port) = url.port() {
            instance.push_str(&format!(":{port}"));
        }
    }
    let path = url.path().trim_matches('/');
    Some(repository_key(
        &instance,
        path.strip_suffix(".git").unwrap_or(path),
    ))
}

pub(in crate::runtime_work::handler) async fn workspace_repositories(
    request: &ExecutionRequest,
) -> Result<Option<Value>, AppIpcError> {
    let Some(origin) = request.extra.get("origin") else {
        return Ok(None);
    };
    if origin["initiatedBy"] != "stand_in"
        || !matches!(
            origin["type"].as_str(),
            Some("stand_in_task" | "issue_dispatch")
        )
    {
        return Ok(None);
    }
    if origin["roleDelegation"].get(TARGET).is_some() {
        return Ok(Some(json!({})));
    }
    let mut roots = request.runtime_workspace_roots.clone();
    if let Some(cwd) = request.cwd().filter(|path| !path.is_empty()) {
        roots.push(cwd.to_owned());
    }
    tokio::task::spawn_blocking(move || {
        roots.sort_unstable();
        roots.dedup();
        let mut keys = json!({});
        for root in roots {
            let Some(info) = crate::runtime_work::response::git_info_for_workspace(None, &root)
            else {
                continue;
            };
            if let Some(key) = info["originUrl"].as_str().and_then(remote_key) {
                keys[key] = json!(true);
            }
        }
        Some(keys)
    })
    .await
    .map_err(|_| denied())
}
