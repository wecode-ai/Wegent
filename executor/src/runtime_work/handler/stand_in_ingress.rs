//! Every connected identity receives source messages under its saved session policy.
mod connector_watch;

use super::stand_in::settings_error;
use super::*;
use crate::runtime_work::connection_host::{assistant_scope, call_scoped, is_temporary_provider};
use crate::task_runtime::personal_stand_in::{
    requires_dingtalk_delegation, source_collection_namespace, source_provider,
    stand_in_collection_connection, stand_in_connection, stand_in_identities,
    CONNECTOR_MARKET_PROVIDER,
};
use crate::task_runtime::stand_in_projection::project_visible_work;

#[derive(Clone, Copy)]
enum ConnectionSubscriber {
    Assistant,
    Conversation,
    Observations,
    SidebarLease,
    DisconnectedProviders,
}

#[derive(Default)]
pub(super) struct ConnectionSubscribers {
    watches: connector_watch::Schedule,
    maintenance_at: i64,
    jobs: [Option<tokio::task::JoinHandle<()>>; 5],
}

impl RuntimeWorkRpcHandler {
    pub(super) fn start_connection_dispatcher(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if self
            .connection_dispatcher_started
            .swap(true, Ordering::AcqRel)
        {
            return;
        }
        let handler = self.clone();
        runtime.spawn(self.clone().run_timer_schedule());
        let mut released = self.ci_turn_released.subscribe();
        runtime.spawn(async move {
            loop {
                let task = tokio::select! {
                    _ = handler.connection_observation_wakeup.notified() => None,
                    next = released.recv() => match next {
                        Ok(task) => Some(task),
                        // Notifications are hints. Replay durable wakeups on overflow.
                        Err(broadcast::error::RecvError::Lagged(_)) => None,
                        Err(broadcast::error::RecvError::Closed) => break,
                    },
                };
                let result = match task {
                    Some(task) => handler.dispatch_released_ci_waits(&task).await,
                    None => {
                        handler
                            .dispatch_conversation_connection_events(false, false)
                            .await
                    }
                };
                if let Err(error) = result {
                    log_executor_event("Connection event delivery failed", &[("code", error.code)]);
                }
            }
        });
    }

    pub(super) fn schedule_connection_subscribers(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let now = chrono::Utc::now().timestamp_millis();
        let mut subscribers = self
            .connection_subscribers
            .lock()
            .expect("connection subscriber lock");
        let maintenance = Self::connection_maintenance_due(&mut subscribers.maintenance_at, now);
        for (kind, enabled) in [
            (ConnectionSubscriber::Assistant, maintenance),
            (ConnectionSubscriber::Conversation, true),
            (ConnectionSubscriber::Observations, true),
            (ConnectionSubscriber::SidebarLease, maintenance),
            (ConnectionSubscriber::DisconnectedProviders, maintenance),
        ] {
            let index = kind as usize;
            if !enabled
                || subscribers.jobs[index]
                    .as_ref()
                    .is_some_and(|job| !job.is_finished())
            {
                continue;
            }
            let handler = self.clone();
            subscribers.jobs[index] = Some(runtime.spawn(async move {
                let result = match kind {
                    ConnectionSubscriber::Assistant => handler.poll_connection_stand_ins().await,
                    ConnectionSubscriber::Conversation => {
                        handler
                            .dispatch_conversation_connection_events(maintenance, true)
                            .await
                    }
                    ConnectionSubscriber::Observations => {
                        handler.poll_connection_observation_sources().await
                    }
                    ConnectionSubscriber::SidebarLease => handler.poll_ui_observers().await,
                    ConnectionSubscriber::DisconnectedProviders => {
                        handler.poll_disconnected_providers().await
                    }
                };
                if let Err(error) = result {
                    log_executor_event("Connection subscriber failed", &[("code", error.code)]);
                }
            }));
        }
    }

    async fn poll_disconnected_providers(&self) -> Result<(), AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        for settings in store
            .all_personal_stand_ins(&self.device_id)
            .map_err(settings_error)?
        {
            let user = settings["userId"].as_i64().unwrap_or_default();
            if let Err(error) = self.verify_local_stand_in_owner(user) {
                log_executor_event(
                    "Git disconnection owner unavailable",
                    &[("code", error.code)],
                );
                continue;
            }
            if let Err(error) = self.reconcile_git_disconnects(&store, user).await {
                log_executor_event(
                    "Stand-in Git disconnection reconciliation deferred",
                    &[("code", error.code)],
                );
            }
            let gate = self.task_send_gate(&format!("stand-in-git-settings:{user}"));
            let Ok(_guard) = gate.try_lock() else {
                continue;
            };
            if let Err(error) = self
                .reconcile_temporary_connection_cleanups(&store, user)
                .await
            {
                log_executor_event(
                    "Temporary assistant connection cleanup deferred",
                    &[("code", error.code)],
                );
            }
        }
        Ok(())
    }

    async fn poll_connection_stand_ins(&self) -> Result<(), AppIpcError> {
        self.reconcile_watch_account();
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        for settings in store
            .all_personal_stand_ins(&self.device_id)
            .map_err(settings_error)?
        {
            let user = settings["userId"].as_i64().unwrap_or_default();
            let stopped = store.stopped_assistant_ids(user).map_err(settings_error)?;
            let mut identities = stand_in_identities(&settings);
            identities.retain(|role| !role["id"].as_str().is_some_and(|id| stopped.contains(id)));
            let receiving: Vec<Value> = identities
                .iter()
                .filter(|role| self.stand_in_role_runs_here(role))
                .cloned()
                .collect();
            let mut sources = collection_sources(&receiving);
            if !sources.is_empty() {
                if let Err(error) = self.verify_local_stand_in_owner(user) {
                    log_executor_event(
                        "Stand-in owner verification deferred",
                        &[("code", error.code)],
                    );
                    continue;
                }
            }
            let store_ref = &store;
            let version = &settings["version"];
            self.schedule_watches(&store, user, version, &mut sources)?;
            let mut collection = stream::iter(sources.into_values())
                .map(|(source, roles)| async move {
                    self.poll_stand_in_connection_source(store_ref, user, &source, &roles, version)
                        .await
                })
                .buffer_unordered(4);
            while let Some(result) = collection.next().await {
                if let Err(error) = result {
                    log_executor_event(
                        "Stand-in source collection deferred",
                        &[("code", error.code)],
                    );
                }
            }
            for mut work in store
                .stand_in_dispatch_candidates(user)
                .map_err(settings_error)?
            {
                let messages = match self.read_reconciled_stand_in_messages(&store, user, &mut work)
                {
                    Ok(messages) => messages,
                    Err(error) if error.code == "stand_in_incomplete_dispatch" => {
                        log_executor_event("Stand-in dispatch deferred", &[("code", error.code)]);
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                let Some(visible) = project_visible_work(&settings, work, messages) else {
                    continue;
                };
                let work = visible.work;
                if work["status"] != "pending" {
                    continue;
                }
                let Some(role) = identities
                    .iter()
                    .find(|role| role["id"] == work["roleId"] && role["enabled"] == true)
                else {
                    continue;
                };
                for message in visible.messages {
                    let source = &message["source"];
                    if message["dispatchStatus"] != "pending"
                        || !stand_in_collection_connection(role, source).is_some_and(|connection| {
                            connection["policy"]["automatic"] == true
                                && !requires_dingtalk_delegation(role, connection)
                        })
                    {
                        continue;
                    }
                    let event = json!({"kind":"connection","source":source,"message":message,"roleIds":[role["id"]],"roleScoped":true});
                    let identity = LocalTaskStore::canonical_connection_event_identity(&event)
                        .unwrap_or_else(|| {
                            json!([
                                source_provider(source),
                                source["profile"],
                                source["kind"],
                                source["id"],
                                message["id"],
                                role["id"]
                            ])
                        });
                    store
                        .enqueue_stand_in_event(user, identity, event)
                        .map_err(settings_error)?;
                }
            }
        }
        Ok(())
    }

    async fn poll_stand_in_connection_source(
        &self,
        store: &LocalTaskStore,
        user: i64,
        source: &Value,
        roles: &[Value],
        version: &Value,
    ) -> Result<Option<i64>, AppIpcError> {
        let mut state = store
            .stand_in_source(user, source)
            .map_err(settings_error)?;
        if !connector_watch::same_checkpoint_source(&state["source"], source) {
            state = Value::Null;
        }
        if connector_watch::pending(source, &state) {
            return Ok(state["checkpoint"]["nextDueMs"].as_i64());
        }
        // Older versions could leave this source waiting an hour on the same timed-out query.
        let legacy_timeout = is_dingtalk_group_timeout(source, &state["error"]["code"])
            && state["checkpoint"]["windowMinutes"].is_null();
        if !legacy_timeout && collection_retry_pending(&state, version) {
            return Ok(state["retryAt"].as_i64());
        }
        let outcome = self
            .collect_connection_source(store, user, source, roles, &state, version)
            .await;
        if source_provider(source) == CONNECTOR_MARKET_PROVIDER
            && self.watch_account() != Some(user)
        {
            return Ok(None);
        }
        save_collection_result(store, user, source, version, &state, outcome)
    }

    async fn collect_connection_source(
        &self,
        store: &LocalTaskStore,
        user: i64,
        source: &Value,
        roles: &[Value],
        state: &Value,
        settings_version: &Value,
    ) -> Result<Value, AppIpcError> {
        let _stage = super::stand_in_diagnostics::CoordinationStage::start(user, "collect_source");
        let mut checkpoint = state.get("checkpoint").cloned().unwrap_or_else(|| {
            if source_provider(source) == crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER
                && state["after"].is_string()
            {
                let mut checkpoint = json!({"after":state["after"],"cursor":state["cursor"]});
                if state["until"].is_string() {
                    checkpoint["until"] = state["until"].clone();
                }
                checkpoint
            } else {
                Value::Null
            }
        });
        let mut gaps = state["collectionGaps"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if is_dingtalk_all_message_group(source) {
            bound_dingtalk_group_recovery(
                source,
                &mut checkpoint,
                &mut gaps,
                chrono::Utc::now(),
                is_dingtalk_group_timeout(source, &state["error"]["code"]),
            );
        }
        let provider = source_provider(source);
        let scope = if is_temporary_provider(provider) {
            let [role] = roles else {
                return Err(AppIpcError::new(
                    "connection_scope_invalid",
                    "Temporary provider requires exactly one bound assistant",
                ));
            };
            role["id"].as_str().map(|role| assistant_scope(user, role))
        } else {
            None
        };
        let page = if provider == CONNECTOR_MARKET_PROVIDER {
            connector_watch::validate_version(store, user, settings_version)?;
            self.observe_connector(store, user, source, roles, &checkpoint)
                .await
                .map_err(|error| error.with_retry_after_ms(connector_watch::INTERVAL_MS))?
        } else {
            call_scoped(
                "collectObservation",
                Some(provider),
                json!({"source":source,"checkpoint":checkpoint}),
                scope.as_deref(),
            )
            .await?
        };
        let messages = page["events"]
            .as_array()
            .ok_or_else(|| {
                AppIpcError::new("connection_response_invalid", "Missing connection events")
            })?
            .clone();
        let checkpoint = page["nextCheckpoint"].as_object().cloned().ok_or_else(|| {
            AppIpcError::new(
                "connection_response_invalid",
                "Missing connection checkpoint",
            )
        })?;
        if let Some(gap) = page.get("coverageGap").filter(|gap| gap.is_object()) {
            if gaps.last() != Some(gap) {
                gaps.push(gap.clone());
                if gaps.len() > 20 {
                    let excess = gaps.len() - 20;
                    gaps.drain(0..excess);
                }
            }
        }
        if provider == CONNECTOR_MARKET_PROVIDER {
            connector_watch::validate_version(store, user, settings_version)?;
        } else {
            validate_collection_version(store, user, &self.device_id, settings_version)?;
        }
        let mut next = json!({"checkpoint":checkpoint});
        if !gaps.is_empty() {
            next["collectionGaps"] = Value::Array(gaps);
        }
        let event_count = messages.len();
        let page = (messages, next);
        let next = self
            .collect_connection_page(store, user, source, roles, page)
            .await?;
        if event_count > 0 {
            log_executor_event(
                "Stand-in source page collected",
                &[
                    ("provider", source_provider(source).to_owned()),
                    (
                        "kind",
                        source["kind"].as_str().unwrap_or_default().to_owned(),
                    ),
                    ("event_count", event_count.to_string()),
                ],
            );
        }
        Ok(next)
    }

    pub(super) async fn collect_connection_page(
        &self,
        store: &LocalTaskStore,
        user: i64,
        source: &Value,
        roles: &[Value],
        page: (Vec<Value>, Value),
    ) -> Result<Value, AppIpcError> {
        let (messages, mut next) = page;
        let has_gaps = next["collectionGaps"].is_array();
        let mut gaps_stored = false;
        let mut failure = None;
        for mut message in messages {
            let concrete = concrete_connection_source(source, &message)?;
            let source = &concrete;
            if git_message_is_echo(store, user, source, &message)? {
                continue;
            }
            if !["id", "text", "at"]
                .iter()
                .all(|key| message[*key].as_str().is_some_and(|text| !text.is_empty()))
            {
                return Err(AppIpcError::new(
                    "connection_response_invalid",
                    "Connection event is missing required fields",
                ));
            }
            LocalTaskStore::validate_connection_message_version(&message)
                .map_err(settings_error)?;
            message_time(&message["at"])?;
            let mut gaps_attached = false;
            let mut manual_roles = Vec::new();
            let mut matched = false;
            for role in roles {
                let role_id = role["id"].as_str().unwrap_or_default();
                let Some(grant) = stand_in_collection_connection(role, source) else {
                    if is_dingtalk_group(source) {
                        if let Some(connection) = stand_in_connection(role, source) {
                            matched = true;
                            let reason =
                                if connection.get("collectionKey") != source.get("collectionKey") {
                                    "collection_partition_mismatch"
                                } else {
                                    "excluded_group"
                                };
                            log_dingtalk_group_intake(source, &message, role_id, reason);
                        }
                    }
                    continue;
                };
                matched = true;
                if requires_dingtalk_delegation(role, grant) {
                    continue;
                }
                if !source_accepts_message(grant, &message) {
                    log_dingtalk_group_intake(
                        source,
                        &message,
                        role_id,
                        "outside_subscription_boundary",
                    );
                    continue;
                }
                if has_gaps && !gaps_attached {
                    message["collectionGaps"] = next["collectionGaps"].clone();
                    gaps_attached = true;
                }
                if grant["policy"]["automatic"] != true {
                    log_dingtalk_group_intake(source, &message, role_id, "manual_only");
                    manual_roles.push(role);
                    continue;
                }
                let role = &role["id"];
                // A shared poll starts at the earliest activation. Dispatch and
                // later receipt matching use this recipient's concrete grant.
                let scoped = concrete_role_grant(grant, source);
                let event = json!({"kind":"connection","source":scoped,"message":message,"roleIds":[role],
                        "roleScoped":true,"roleEnabledAfter":grant["enabledAfter"]});
                let event_identity = LocalTaskStore::canonical_connection_event_identity(&event)
                    .unwrap_or_else(|| {
                        json!([
                            source_provider(source),
                            source["profile"],
                            source["kind"],
                            source["id"],
                            message["id"],
                            role
                        ])
                    });
                let record = store
                    .enqueue_stand_in_event(user, event_identity, event)
                    .map_err(|error| {
                        log_dingtalk_group_intake(source, &message, role_id, "enqueue_failed");
                        settings_error(error)
                    })?;
                gaps_stored |= !gaps_stored
                    && gaps_attached
                    && record["message"]["collectionGaps"] == message["collectionGaps"];
                log_dingtalk_group_intake(
                    source,
                    &message,
                    role_id,
                    record["status"].as_str().unwrap_or("unknown_queue_status"),
                );
            }
            if !matched {
                log_dingtalk_group_intake(source, &message, "", "no_matching_subscription");
            }
            for role in manual_roles {
                match self
                    .collect_connection_message(store, user, role, source, &message)
                    .await
                {
                    Ok(stored) => gaps_stored |= stored,
                    Err(error) => {
                        log_executor_event(
                            "Connection message persistence failed",
                            &[
                                ("role_id", role["id"].to_string()),
                                ("message_id", message["id"].to_string()),
                                ("error", error.message.clone()),
                            ],
                        );
                        failure.get_or_insert(error);
                    }
                }
            }
        }
        if gaps_stored {
            next.as_object_mut().unwrap().remove("collectionGaps");
        }
        failure.map_or(Ok(next), Err)
    }

    pub(super) async fn collect_connection_message(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        source: &Value,
        message: &Value,
    ) -> Result<bool, AppIpcError> {
        let role_id = role["id"].as_str().unwrap_or_default();
        if git_message_is_echo(store, user, source, message)? {
            return Ok(false);
        }
        let target = self.connection_session_target(store, user, role, source, message)?;
        let connection = stand_in_collection_connection(role, source)
            .ok_or_else(|| AppIpcError::new("source_removed", "Source was disconnected"))?;
        let connection = concrete_role_grant(connection, source);
        if let Some(id) = &target {
            store
                .ensure_coordinated_work(
                    user,
                    role_id,
                    id,
                    &connection,
                    message["text"].as_str().unwrap_or("Work"),
                )
                .map_err(settings_error)?;
        }
        let (_, stored) = store
            .ingest_stand_in_message_with_record(
                user,
                role_id,
                &connection,
                message,
                target.as_deref(),
            )
            .map_err(settings_error)?;
        Ok(message["collectionGaps"].is_array()
            && stored["collectionGaps"] == message["collectionGaps"])
    }
}

fn concrete_role_grant(grant: &Value, source: &Value) -> Value {
    let mut scoped = grant.clone();
    if scoped["scope"] == "all" {
        scoped.as_object_mut().unwrap().remove("scope");
        scoped["id"] = source["id"].clone();
        scoped["name"] = source["name"].clone();
    }
    scoped
}

fn collection_source_key(source: &Value) -> String {
    json!([
        source_collection_namespace(source),
        source["kind"],
        source["id"]
    ])
    .to_string()
}

fn collection_sources(
    identities: &[Value],
) -> std::collections::BTreeMap<String, (Value, Vec<Value>)> {
    let mut sources = std::collections::BTreeMap::<String, (Value, Vec<Value>)>::new();
    for identity in identities
        .iter()
        .filter(|identity| identity["enabled"] == true)
    {
        for source in identity["connections"].as_array().into_iter().flatten() {
            let watch = source_provider(source) == CONNECTOR_MARKET_PROVIDER;
            if requires_dingtalk_delegation(identity, source)
                || (watch && source["policy"]["automatic"] != true)
            {
                continue;
            }
            let entry = sources
                .entry(collection_source_key(source))
                .or_insert_with(|| (source.clone(), Vec::new()));
            if source["enabledAfter"].as_str() < entry.0["enabledAfter"].as_str() {
                entry.0 = source.clone();
            }
            entry.1.push(connector_watch::recipient(identity, source));
        }
    }
    sources
}

fn concrete_connection_source(source: &Value, message: &Value) -> Result<Value, AppIpcError> {
    let mut result = source.clone();
    if source["scope"] != "all" {
        return Ok(result);
    }
    let resource = &message["resource"];
    if resource["kind"] != source["kind"]
        || !["id", "name"].iter().all(|key| {
            resource[*key]
                .as_str()
                .is_some_and(|value| !value.trim().is_empty() && value.len() <= 512)
        })
        || resource["id"] == "*"
    {
        return Err(AppIpcError::new(
            "connection_response_invalid",
            "Missing concrete event resource",
        ));
    }
    result.as_object_mut().unwrap().remove("scope");
    result["id"] = resource["id"].clone();
    result["name"] = resource["name"].clone();
    Ok(result)
}

fn collection_retry_pending(state: &Value, version: &Value) -> bool {
    state["version"] == *version
        && state["error"]["retryable"] == true
        && state["retryAt"]
            .as_i64()
            .is_some_and(|at| at > chrono::Utc::now().timestamp_millis())
}

fn is_dingtalk_group(source: &Value) -> bool {
    source_provider(source) == crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER
        && source["kind"] == "group"
}

fn log_dingtalk_group_intake(source: &Value, message: &Value, role_id: &str, outcome: &str) {
    if is_dingtalk_group(source) {
        log_executor_event(
            "DingTalk group intake",
            &[
                ("group_id", source["id"].to_string()),
                ("message_id", message["id"].to_string()),
                ("role_id", role_id.to_owned()),
                ("outcome", outcome.to_owned()),
            ],
        );
    }
}

fn is_dingtalk_group_timeout(source: &Value, code: &Value) -> bool {
    is_dingtalk_all_message_group(source) && code == "request_timeout"
}

fn is_dingtalk_all_message_group(source: &Value) -> bool {
    is_dingtalk_group(source) && source["collectionKey"] == "all-messages"
}

fn bound_dingtalk_group_recovery(
    source: &Value,
    checkpoint: &mut Value,
    gaps: &mut Vec<Value>,
    now: chrono::DateTime<chrono::Utc>,
    timed_out: bool,
) {
    let cutoff = now - chrono::Duration::minutes(5);
    if let Some(until) = checkpoint["until"].as_str() {
        // Finish normal pagination. A page that timed out may have aged out of recovery.
        if !timed_out
            || chrono::DateTime::parse_from_rfc3339(until).is_ok_and(|until| until >= cutoff)
        {
            return;
        }
    }
    let after = checkpoint["after"]
        .as_str()
        .or_else(|| source["enabledAfter"].as_str());
    let Some(after) = after.and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()) else {
        return;
    };
    if after >= cutoff {
        return;
    }
    let until = cutoff.to_rfc3339();
    if let Some(previous) = gaps.last_mut().filter(|gap| {
        gap["until"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            == Some(after)
    }) {
        previous["until"] = json!(until);
    } else {
        gaps.push(
            json!({"from":after.to_rfc3339(),"until":until,"reason":"recovery_window_limit"}),
        );
    }
    let window = checkpoint["windowMinutes"].clone();
    *checkpoint = json!({"after":until,"cursor":"0"});
    if window.is_number() {
        checkpoint["windowMinutes"] = window;
    }
}

fn recover_dingtalk_group_checkpoint(source: &Value, state: &mut Value) {
    let checkpoint = &state["checkpoint"];
    let minutes = match checkpoint["windowMinutes"].as_u64() {
        Some(1) => return,
        Some(5) => 1,
        _ => 5,
    };
    let after = checkpoint["after"]
        .as_str()
        .or_else(|| state["after"].as_str())
        .unwrap_or_else(|| source["enabledAfter"].as_str().unwrap_or_default());
    let mut next = checkpoint.as_object().cloned().unwrap_or_default();
    // A cursor belongs to its original query window.
    next.remove("until");
    next.insert("after".into(), json!(after));
    next.insert("cursor".into(), json!("0"));
    next.insert("windowMinutes".into(), json!(minutes));
    state["checkpoint"] = Value::Object(next);
}

fn save_collection_result(
    store: &LocalTaskStore,
    user: i64,
    source: &Value,
    version: &Value,
    state: &Value,
    outcome: Result<Value, AppIpcError>,
) -> Result<Option<i64>, AppIpcError> {
    let mut next = match outcome {
        Ok(next) => next,
        // Startup and host restarts must not latch a source error until settings change.
        Err(error) if error.code == "connection_host_unavailable" => return Ok(None),
        Err(error) if connector_watch::defer_to_next_cycle(source, &error.code) => return Ok(None),
        Err(error) => {
            let mut next = if state.is_object() {
                state.clone()
            } else {
                json!({})
            };
            next["error"] = json!({"code":error.code,"message":error.message,"retryable":true});
            if let Some(code) = &error.provider_code {
                next["error"]["providerCode"] = json!(code);
            }
            if let Some(delay) = error.retry_after_ms.or_else(|| {
                super::super::connection_host::collection_runtime_retry_after_ms(&error.code)
            }) {
                let now = chrono::Utc::now();
                let failures = state["failures"]
                    .as_u64()
                    .unwrap_or(0)
                    .saturating_add(1)
                    .min(10);
                next["failures"] = json!(failures);
                let group_timeout = is_dingtalk_group_timeout(source, &next["error"]["code"]);
                if group_timeout {
                    recover_dingtalk_group_checkpoint(source, &mut next);
                }
                let direct_read = source_provider(source)
                    == crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER
                    && source["kind"] == "direct"
                    && matches!(
                        error.code.as_str(),
                        "connection_cli_request_unavailable" | "request_timeout"
                    );
                let retry_after_ms = if group_timeout || direct_read {
                    30_000
                } else {
                    (30_000_i64 << failures.saturating_sub(1).min(7)).min(3_600_000)
                }
                .max(delay as i64);
                next["retryAt"] = json!(now.timestamp_millis() + retry_after_ms);
                log_executor_event(
                    "Stand-in source collection retry scheduled",
                    &[
                        ("provider", source_provider(source).to_owned()),
                        (
                            "kind",
                            source["kind"].as_str().unwrap_or_default().to_owned(),
                        ),
                        ("code", error.code),
                        ("retry_after_ms", retry_after_ms.to_string()),
                        (
                            "group_id",
                            if is_dingtalk_group(source) {
                                source["id"].to_string()
                            } else {
                                String::new()
                            },
                        ),
                    ],
                );
            } else {
                next.as_object_mut().unwrap().remove("retryAt");
                next.as_object_mut().unwrap().remove("failures");
            }
            next
        }
    };
    next["version"] = version.clone();
    store
        .save_stand_in_source(user, source, &next)
        .map_err(settings_error)?;
    Ok(next["retryAt"]
        .as_i64()
        .or_else(|| next["checkpoint"]["nextDueMs"].as_i64()))
}

fn validate_collection_version(
    store: &LocalTaskStore,
    user: i64,
    device: &str,
    version: &Value,
) -> Result<(), AppIpcError> {
    let current = store
        .personal_stand_in(user, device)
        .map_err(settings_error)?;
    if current["version"] != *version {
        return Err(AppIpcError::new(
            "connection_configuration_changed",
            "Connection settings changed during collection",
        ));
    }
    Ok(())
}

pub(super) fn git_message_is_echo(
    store: &LocalTaskStore,
    user: i64,
    source: &Value,
    message: &Value,
) -> Result<bool, AppIpcError> {
    if source_provider(source).starts_with(super::super::git_connections::PACKAGE) {
        if let (Some(profile), Some(id)) = (
            source["profile"].as_str(),
            message["id"]
                .as_str()
                .filter(|id| id.starts_with("git-canonical:")),
        ) {
            return store
                .git_sent_event(user, profile, id)
                .map_err(settings_error);
        }
    }
    Ok(false)
}

// Keep existing intake policy separate from generic subscription initialization receipts.
pub(super) fn source_accepts_message(source: &Value, message: &Value) -> bool {
    let provider = source_provider(source);
    if provider == crate::task_runtime::personal_stand_in::EMAIL_PROVIDER
        || (provider != CONNECTOR_MARKET_PROVIDER
            && crate::runtime_work::connection_host::uses_ordered_activation(provider))
        || (provider.starts_with(super::super::git_connections::PACKAGE)
            && super::super::git_connections::uses_webhook(source))
    {
        let boundary = &source["boundary"];
        let position = &message["position"];
        return boundary["partition"].is_string()
            && boundary["partition"] == position["partition"]
            && boundary["sequence"]
                .as_u64()
                .zip(position["sequence"].as_u64())
                .is_some_and(|(start, received)| received > start);
    }
    source["enabledAfter"]
        .as_str()
        .and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok())
        .is_some_and(|enabled| {
            message_time(&message["at"]).is_ok_and(|received| {
                wegent_protocol::connection_events::matches_activation_time(
                    message,
                    enabled.timestamp_millis(),
                    received,
                )
            })
        })
}

#[cfg(test)]
mod ordered_email_tests {
    use super::*;

    #[test]
    fn dingtalk_intake_keeps_its_time_gate_even_with_a_newer_position() {
        let source = json!({"providerId":"@wegent/dsh-connection-dingtalk/dingtalk",
            "enabledAfter":"2026-11-04T00:00:00Z",
            "boundary":{"partition":"events","sequence":5}});
        let mut message = json!({"at":"2000-01-01T00:00:00Z",
            "position":{"partition":"events","sequence":6}});
        assert!(!source_accepts_message(&source, &message));
        message["at"] = Value::Null;
        assert!(!source_accepts_message(&source, &message));
        message["at"] = json!("2026-11-04T00:00:01Z");
        assert!(source_accepts_message(&source, &message));
    }

    #[test]
    fn git_cli_repository_intake_uses_activation_time_without_a_cloud_boundary() {
        let source = json!({"providerId":"@wegent/dsh-connection-git/github", "kind":"repository", "transport":"cli", "enabledAfter":"2026-11-04T00:00:00Z"});
        assert!(!source_accepts_message(
            &source,
            &json!({"at":"2026-11-03T23:59:59Z"})
        ));
        assert!(source_accepts_message(
            &source,
            &json!({"at":"2026-11-04T00:00:01Z"})
        ));
        let mut webhook = source.clone();
        webhook.as_object_mut().unwrap().remove("transport");
        assert!(!source_accepts_message(
            &webhook,
            &json!({"at":"2026-11-04T00:00:01Z"})
        ));
    }

    #[test]
    fn ordered_email_intake_uses_each_roles_uid_boundary_instead_of_timestamp_precision() {
        let mut source = json!({"providerId":crate::task_runtime::personal_stand_in::EMAIL_PROVIDER,
            "boundary":{"partition":"123","sequence":5},"enabledAfter":"2026-11-04T00:00:00.500Z"});
        let mut message =
            json!({"at":"2026-11-04T00:00:00Z","position":{"partition":"123","sequence":6}});
        assert!(source_accepts_message(&source, &message));
        source["boundary"]["sequence"] = json!(6);
        assert!(!source_accepts_message(&source, &message));
        message["position"]["sequence"] = json!(7);
        assert!(source_accepts_message(&source, &message));
        message["position"]["partition"] = json!("reset");
        assert!(!source_accepts_message(&source, &message));
        source.as_object_mut().unwrap().remove("boundary");
        assert!(!source_accepts_message(&source, &message));
    }

    #[test]
    fn dynamic_ordered_activation_provider_uses_boundary_gate() {
        let _lock = crate::test_env::lock();
        let manifest = json!({
            "name": "@example/ordered-mail",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{
                        "id": "inbox",
                        "uses": [],
                        "channel": "email",
                        "activationMode": "ordered"
                    }]
                }
            }
        });
        crate::runtime_work::connection_host::set_managed_manifests(vec![manifest]);
        let source = json!({
            "providerId": "@example/ordered-mail/inbox",
            "boundary": {"partition": "p1", "sequence": 10},
            "enabledAfter": "2026-11-04T00:00:00.500Z"
        });
        assert!(source_accepts_message(
            &source,
            &json!({"at": "2026-11-04T00:00:00Z", "position": {"partition": "p1", "sequence": 11}})
        ));
        assert!(!source_accepts_message(
            &source,
            &json!({"at": "2026-11-04T00:00:01Z", "position": {"partition": "p1", "sequence": 10}})
        ));
        crate::runtime_work::connection_host::clear_account_manifests();
    }
}

pub(super) fn message_time(value: &Value) -> Result<i64, AppIpcError> {
    value
        .as_str()
        .and_then(wegent_local_task_store::store::connection_message_millis)
        .ok_or_else(|| {
            AppIpcError::new(
                "connection_response_invalid",
                "Message timestamp is invalid or ambiguous",
            )
        })
}

#[cfg(test)]
#[path = "stand_in_ingress_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "stand_in_event_versions_tests.rs"]
mod event_versions_tests;
