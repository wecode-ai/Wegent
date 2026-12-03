//! Persist ordered receiver bindings independently of intake readiness.
use super::*;
use crate::runtime_work::git_connections;
use crate::runtime_work::handler::git_connections::{CheckedGitRepository, GitReceiverIndex};
use std::collections::hash_map::Entry;
use std::sync::Mutex;

type ReceiverBoundaryKey = (Option<String>, Option<String>, bool);

struct OrderedGrant<'a> {
    role: &'a Value,
    source: &'a Value,
    version: &'a Value,
}

#[derive(Default)]
pub(super) struct OrderedGrantSnapshot(Mutex<Option<OrderedGrantIndex>>);

struct OrderedGrantIndex {
    version: i64,
    roles: HashMap<String, OrderedRoleGrants>,
}

struct OrderedRoleGrants {
    device: Option<String>,
    sources: HashMap<String, Value>,
}

impl OrderedGrantIndex {
    fn new(version: i64, mut settings: Value) -> Self {
        let primary = settings
            .as_object_mut()
            .and_then(|fields| fields.remove("primary"));
        let roles = settings["roles"]
            .as_array_mut()
            .map(std::mem::take)
            .unwrap_or_default();
        let roles = primary
            .into_iter()
            .map(|role| ("@primary".to_owned(), role))
            .chain(
                roles
                    .into_iter()
                    .filter_map(|role| Some((role["id"].as_str()?.to_owned(), role))),
            )
            .filter(|(_, role)| role["enabled"] == true)
            .map(|(id, mut role)| {
                let device = role["executionDeviceId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned);
                let sources = role["connections"]
                    .as_array_mut()
                    .map(std::mem::take)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(source_needs_ordered_boundary)
                    .map(|source| (collection_grant_key(&source), source))
                    .collect();
                (id, OrderedRoleGrants { device, sources })
            })
            .collect();
        Self { version, roles }
    }
}

impl OrderedGrantSnapshot {
    fn matches(
        &self,
        handler: &RuntimeWorkRpcHandler,
        store: &LocalTaskStore,
        user: i64,
        version: i64,
        grant: &OrderedGrant<'_>,
    ) -> Result<bool, AppIpcError> {
        let mut current = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if current
            .as_ref()
            .is_none_or(|index| index.version != version)
        {
            // Concurrent source groups share one projected profile for each observed revision.
            let settings = store
                .read_personal_stand_in(user, &handler.device_id)
                .map_err(settings_error)?;
            if settings["version"].as_i64() != Some(version)
                || !settings["lifecycle"]["status"].is_null()
            {
                return Ok(false);
            }
            *current = Some(OrderedGrantIndex::new(version, settings));
        }
        let role = current
            .as_ref()
            .and_then(|index| index.roles.get(grant.role.as_str()?));
        Ok(role.is_some_and(|role| {
            role.device
                .as_deref()
                .is_none_or(|device| handler.stand_in_device_runs_here(device))
                && role.sources.get(&collection_grant_key(grant.source)) == Some(grant.source)
        }))
    }
}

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
    grants: &'a OrderedGrantSnapshot,
    boundaries: HashMap<ReceiverBoundaryKey, Result<Value, AppIpcError>>,
    repositories: HashMap<String, Result<CheckedGitRepository, AppIpcError>>,
}

impl<'a> OrderedConnectionPass<'a> {
    pub(super) fn new(receivers: &'a GitReceiverIndex, grants: &'a OrderedGrantSnapshot) -> Self {
        Self {
            receivers,
            grants,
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
        let grant = OrderedGrant {
            role: role_id,
            source: &pending,
            version: &version,
        };
        self.apply_ordered_boundary_result(store, user, grant, result, activation.grants)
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
        let grant = OrderedGrant {
            role: role_id,
            source: pending,
            version,
        };
        let repository = match activation.git_repository(self, pending).await {
            Ok(repository) => repository,
            Err(error) => {
                return self
                    .defer_ordered_activation(store, user, grant, error, activation.grants)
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
                .defer_ordered_activation(store, user, grant, error, activation.grants)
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
        grant: OrderedGrant<'_>,
        error: AppIpcError,
        grants: &OrderedGrantSnapshot,
    ) -> Result<OrderedActivation<T>, AppIpcError> {
        self.apply_ordered_boundary_result(store, user, grant, Err(error), grants)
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
        grant: OrderedGrant<'_>,
        result: Result<Value, AppIpcError>,
        grants: &OrderedGrantSnapshot,
    ) -> Result<OrderedActivation<Value>, AppIpcError> {
        let processing = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _processing = processing.lock().await;
        self.verify_local_stand_in_owner(user)?;
        let Some(version) = store
            .active_stand_in_ordered_version(user)
            .map_err(settings_error)?
        else {
            return Ok(OrderedActivation::Deferred);
        };
        if grant.version.as_i64() != Some(version)
            && !grants.matches(self, store, user, version, &grant)?
        {
            return Ok(OrderedActivation::Deferred);
        }
        let version = json!(version);
        let role = grant.role.as_str().unwrap_or_default();
        let pending = grant.source;
        match result {
            Ok(boundary) => {
                let inserted = store
                    .save_stand_in_ordered_boundary(user, role, pending, &version, &boundary)
                    .map_err(settings_error)?;
                if inserted {
                    let mut source = pending.clone();
                    source["boundary"] = boundary;
                    source.as_object_mut().unwrap().remove("resumePending");
                    return Ok(OrderedActivation::Ready(source));
                }
            }
            Err(error) => {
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
