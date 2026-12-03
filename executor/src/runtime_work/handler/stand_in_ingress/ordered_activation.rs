//! Persist ordered receiver bindings independently of intake readiness.
use super::*;
use crate::runtime_work::git_connections;
use crate::runtime_work::handler::git_connections::{CheckedGitRepository, GitReceiverIndex};
use std::collections::hash_map::Entry;

type ReceiverBoundaryKey = (Option<String>, Option<String>, bool);

pub(super) enum OrderedActivation<T> {
    Ready(T),
    Deferred,
    Blocked,
}

fn blocks_ordered_activation(error: &AppIpcError) -> bool {
    matches!(
        error.code.as_str(),
        "git_binding_changed" | "git_repository_changed"
    )
}

fn ordered_retry_result(
    source: &Value,
    version: &Value,
    state: &Value,
    mut error: AppIpcError,
) -> Option<Value> {
    // An authoritative identity mismatch cannot be repaired by another lookup.
    let blocked = blocks_ordered_activation(&error);
    if blocked {
        error.retry_after_ms = None;
    } else if error.retry_after_ms.is_none() {
        error.retry_after_ms = Some(30_000);
    }
    let mut result = collection_result(source, version, state, Err(error))?;
    if blocked {
        result["error"]["retryable"] = json!(false);
    }
    Some(result)
}

pub(super) struct OrderedConnectionPass<'a> {
    receivers: &'a GitReceiverIndex,
    boundaries: HashMap<ReceiverBoundaryKey, Result<Value, AppIpcError>>,
    repositories: HashMap<String, Result<CheckedGitRepository, AppIpcError>>,
}

impl<'a> OrderedConnectionPass<'a> {
    pub(super) fn new(receivers: &'a GitReceiverIndex) -> Self {
        Self {
            receivers,
            boundaries: HashMap::new(),
            repositories: HashMap::new(),
        }
    }

    async fn git_repository(
        &mut self,
        handler: &RuntimeWorkRpcHandler,
        source: &Value,
    ) -> Result<&CheckedGitRepository, AppIpcError> {
        let name = source["name"].as_str().unwrap_or_default();
        let result = match self.repositories.entry(name.to_owned()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(handler.read_git_binding_repository(source).await),
        };
        let repository = result.as_ref().map_err(Clone::clone)?;
        if source["pendingTakeover"] == true {
            self.receivers.load(handler).await?;
        }
        Ok(repository)
    }

    async fn boundary(
        &mut self,
        handler: &RuntimeWorkRpcHandler,
        source: &Value,
    ) -> Result<Value, AppIpcError> {
        // The caller groups by provider, account and resource. A webhook handoff
        // and fresh intake can ask the same receiver for different cursors.
        let key = (
            source["subscriptionId"].as_str().map(str::to_owned),
            source["generation"].as_str().map(str::to_owned),
            source["resumePending"] == true,
        );
        if let Some(result) = self.boundaries.get(&key) {
            return result.clone();
        }
        let result = handler.initialize_ordered_connection(source).await;
        self.boundaries.insert(key, result.clone());
        result
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn reconcile_ordered_connection(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        pending: &Value,
        version: &Value,
        activation: &mut OrderedConnectionPass<'_>,
    ) -> Result<OrderedActivation<Value>, AppIpcError> {
        let needs_binding = source_provider(pending).starts_with(git_connections::PACKAGE)
            && git_connections::uses_webhook(pending)
            && (pending["pendingTakeover"] == true || !pending["subscriptionId"].is_string());
        self.verify_local_stand_in_owner(user)?;
        let role_id = &role["id"];
        let state = store
            .stand_in_ordered_retry(user, role_id.as_str().unwrap_or_default(), pending, version)
            .map_err(settings_error)?;
        if state["error"]["retryable"] == false {
            return Ok(OrderedActivation::Blocked);
        }
        if collection_retry_pending(&state, version) {
            return Ok(OrderedActivation::Deferred);
        }
        let mut pending = pending.clone();
        let mut version = version.clone();
        if needs_binding {
            match self
                .reconcile_git_binding(store, user, role, &pending, &version, activation)
                .await?
            {
                OrderedActivation::Ready((source, saved_version)) => {
                    pending = source;
                    version = saved_version;
                }
                OrderedActivation::Deferred => return Ok(OrderedActivation::Deferred),
                OrderedActivation::Blocked => return Ok(OrderedActivation::Blocked),
            }
        }

        let result = activation.boundary(self, &pending).await;
        self.apply_ordered_boundary_result(store, user, role_id, &pending, &version, result)
            .await
    }

    async fn reconcile_git_binding(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        pending: &Value,
        version: &Value,
        activation: &mut OrderedConnectionPass<'_>,
    ) -> Result<OrderedActivation<(Value, Value)>, AppIpcError> {
        let role_id = &role["id"];
        let receivers = activation.receivers;
        let repository = match activation.git_repository(self, pending).await {
            Ok(repository) => repository,
            Err(error) => {
                return self
                    .defer_ordered_activation(store, user, role_id, pending, version, error)
                    .await;
            }
        };

        // Serialize the receiver mutation and its durable result with other Git changes.
        let git = self.task_send_gate(&format!("stand-in-git-settings:{user}"));
        let _git = git.lock().await;
        let processing = self.task_send_gate(&format!("stand-in-processing:{user}"));
        {
            let _processing = processing.lock().await;
            if !self.stand_in_role_runs_here(role)
                || !store
                    .current_pending_stand_in_receiver(
                        user,
                        role_id.as_str().unwrap_or_default(),
                        pending,
                        version,
                    )
                    .map_err(settings_error)?
            {
                return Ok(OrderedActivation::Deferred);
            }
            self.verify_local_stand_in_owner(user)?;
        }
        let mut prepared = pending.clone();
        let binding = async {
            let change = self.git_binding_change(pending, repository, receivers)?;
            self.apply_git_binding_change(&mut prepared, change).await
        };
        if let Err(error) = binding.await {
            return self
                .defer_ordered_activation(store, user, role_id, pending, version, error)
                .await;
        }
        receivers.record_binding(&prepared, &self.device_id);
        let _processing = processing.lock().await;
        self.record_ordered_git_binding(store, user, role, pending, version, &prepared)
            .map(|binding| binding.map_or(OrderedActivation::Deferred, OrderedActivation::Ready))
    }

    async fn defer_ordered_activation<T>(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role_id: &Value,
        source: &Value,
        version: &Value,
        error: AppIpcError,
    ) -> Result<OrderedActivation<T>, AppIpcError> {
        self.apply_ordered_boundary_result(store, user, role_id, source, version, Err(error))
            .await
            .map(|outcome| match outcome {
                OrderedActivation::Blocked => OrderedActivation::Blocked,
                _ => OrderedActivation::Deferred,
            })
    }

    // Both gates are held here. A matching version still authorizes the observed grant.
    fn record_ordered_git_binding(
        &self,
        store: &LocalTaskStore,
        user: i64,
        observed_role: &Value,
        pending: &Value,
        version: &Value,
        prepared: &Value,
    ) -> Result<Option<(Value, Value)>, AppIpcError> {
        if let Err(error) = self.verify_local_stand_in_owner(user) {
            store
                .queue_unbound_git_connection(user, prepared)
                .map_err(settings_error)?;
            return Err(error);
        }
        let role_id = &observed_role["id"];
        let role_name = role_id.as_str().unwrap_or_default();
        if self.stand_in_role_runs_here(observed_role)
            && persist_receiver(store, user, role_name, pending, version, prepared)?
        {
            return Ok(Some((prepared.clone(), version.clone())));
        }

        // An intervening save or stop can move the version during the network call.
        // Consult the current grant once before deciding whether to attach or clean up.
        let settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let role = if role_id == "@primary" {
            settings.get("primary")
        } else {
            settings["roles"]
                .as_array()
                .and_then(|roles| roles.iter().find(|role| role["id"] == *role_id))
        };
        let grant = role
            .filter(|role| self.stand_in_role_runs_here(role))
            .and_then(|role| role["connections"].as_array())
            .and_then(|connections| {
                connections.iter().find(|source| {
                    // A subsequent resume can restamp time-based grants.
                    let mut expected = pending.clone();
                    expected["enabledAfter"] = source["enabledAfter"].clone();
                    **source == expected
                })
            });
        if let Some(source) = grant {
            let mut bound = prepared.clone();
            bound["enabledAfter"] = source["enabledAfter"].clone();
            let version = &settings["version"];
            if persist_receiver(store, user, role_name, source, version, &bound)? {
                let active = settings["lifecycle"]["status"].is_null()
                    && role.is_some_and(|role| role["enabled"] == true);
                return Ok(active.then(|| (bound, version.clone())));
            }
        }

        store
            .queue_unbound_git_connection(user, prepared)
            .map_err(settings_error)?;
        Ok(None)
    }

    async fn apply_ordered_boundary_result(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role_id: &Value,
        pending: &Value,
        version: &Value,
        result: Result<Value, AppIpcError>,
    ) -> Result<OrderedActivation<Value>, AppIpcError> {
        let processing = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _processing = processing.lock().await;
        self.verify_local_stand_in_owner(user)?;
        let version = if store
            .current_stand_in_ordered_version(user, version)
            .map_err(settings_error)?
        {
            version.clone()
        } else {
            // An adjacent settings edit can advance the revision with the same intake grant.
            // A changed source or a new activation stamp cannot reuse this result.
            let mut settings = store
                .read_personal_stand_in(user, &self.device_id)
                .map_err(settings_error)?;
            if self
                .ordered_connection_mut(&mut settings, role_id, pending)
                .is_none()
            {
                return Ok(OrderedActivation::Deferred);
            }
            settings["version"].clone()
        };
        match result {
            Ok(boundary) => {
                let inserted = store
                    .save_stand_in_ordered_boundary(
                        user,
                        role_id.as_str().unwrap_or_default(),
                        pending,
                        &version,
                        &boundary,
                    )
                    .map_err(settings_error)?;
                if inserted {
                    let mut source = pending.clone();
                    source["boundary"] = boundary;
                    source.as_object_mut().unwrap().remove("resumePending");
                    return Ok(OrderedActivation::Ready(source));
                }
            }
            Err(error) => {
                let role = role_id.as_str().unwrap_or_default();
                let state = store
                    .stand_in_ordered_retry(user, role, pending, &version)
                    .map_err(settings_error)?;
                if let Some(retry) = ordered_retry_result(pending, &version, &state, error) {
                    let blocked = retry["error"]["retryable"] == false;
                    store
                        .save_stand_in_ordered_retry(user, role, pending, &version, retry)
                        .map_err(settings_error)?;
                    if blocked {
                        return Ok(OrderedActivation::Blocked);
                    }
                }
            }
        }
        Ok(OrderedActivation::Deferred)
    }

    fn ordered_connection_mut<'a>(
        &self,
        settings: &'a mut Value,
        role_id: &Value,
        pending: &Value,
    ) -> Option<&'a mut Value> {
        if !settings["lifecycle"]["status"].is_null() {
            return None;
        }
        let role = self.ordered_role_mut(settings, role_id)?;
        if role["enabled"] != true {
            return None;
        }
        role["connections"]
            .as_array_mut()?
            .iter_mut()
            .find(|source| **source == *pending)
    }

    fn ordered_role_mut<'a>(
        &self,
        settings: &'a mut Value,
        role_id: &Value,
    ) -> Option<&'a mut Value> {
        let role = if role_id == "@primary" {
            settings.get_mut("primary")
        } else {
            settings["roles"]
                .as_array_mut()?
                .iter_mut()
                .find(|role| role["id"] == *role_id)
        }?;
        self.stand_in_role_runs_here(role).then_some(role)
    }
}

fn persist_receiver(
    store: &LocalTaskStore,
    user: i64,
    role: &str,
    pending: &Value,
    version: &Value,
    bound: &Value,
) -> Result<bool, AppIpcError> {
    match store.save_stand_in_receiver_binding(user, role, pending, version, bound) {
        Ok(saved) => Ok(saved),
        Err(error) => {
            store
                .queue_unbound_git_connection(user, bound)
                .map_err(settings_error)?;
            Err(settings_error(error))
        }
    }
}

#[cfg(test)]
mod tests;
