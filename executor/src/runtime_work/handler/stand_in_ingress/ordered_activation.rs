//! Persist ordered receiver bindings independently of intake readiness.
use super::*;
use crate::runtime_work::git_connections;

impl RuntimeWorkRpcHandler {
    pub(super) async fn poll_ordered_connection_activations(
        &self,
        profiles: &[Value],
    ) -> Result<(), AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let mut pending = Vec::new();
        for settings in profiles {
            if !settings["lifecycle"]["status"].is_null() {
                continue;
            }
            let user = settings["userId"].as_i64().unwrap_or_default();
            for role in stand_in_identities(settings) {
                if !self.stand_in_role_runs_here(&role) {
                    continue;
                }
                for source in pending_ordered_sources(&role) {
                    pending.push((
                        user,
                        role["id"].clone(),
                        source.clone(),
                        &settings["version"],
                    ));
                }
            }
        }
        let store = &store;
        stream::iter(pending)
            .for_each_concurrent(4, |(user, role, source, version)| async move {
                if let Err(error) = self
                    .reconcile_ordered_connection(store, user, &role, &source, version)
                    .await
                {
                    log_executor_event(
                        "Stand-in source reconciliation deferred",
                        &[("code", error.code)],
                    );
                }
            })
            .await;
        Ok(())
    }

    async fn reconcile_ordered_connection(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role_id: &Value,
        pending: &Value,
        version: &Value,
    ) -> Result<(), AppIpcError> {
        let needs_binding = source_provider(pending).starts_with(git_connections::PACKAGE)
            && git_connections::uses_webhook(pending)
            && (pending["pendingTakeover"] == true || !pending["subscriptionId"].is_string());
        self.verify_local_stand_in_owner(user)?;
        let state = read_collection_state(store, user, pending)?;
        if collection_retry_pending(&state, version) {
            return Ok(());
        }
        let mut pending = pending.clone();
        let mut version = version.clone();
        if needs_binding {
            let Some((source, saved_version)) = self
                .reconcile_git_binding(store, user, role_id, &pending, &version)
                .await?
            else {
                return Ok(());
            };
            pending = source;
            version = saved_version;
        }

        let result = self.initialize_ordered_connection(&pending).await;
        self.apply_ordered_boundary_result(store, user, role_id, &pending, &version, result)
            .await
    }

    async fn reconcile_git_binding(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role_id: &Value,
        pending: &Value,
        version: &Value,
    ) -> Result<Option<(Value, Value)>, AppIpcError> {
        let change = match self.read_git_binding_change(pending).await {
            Ok(change) => change,
            Err(error) => {
                self.apply_ordered_boundary_result(
                    store,
                    user,
                    role_id,
                    pending,
                    version,
                    Err(error),
                )
                .await?;
                return Ok(None);
            }
        };

        // Serialize the receiver mutation and its durable result with other Git changes.
        let git = self.task_send_gate(&format!("stand-in-git-settings:{user}"));
        let _git = git.lock().await;
        let processing = self.task_send_gate(&format!("stand-in-processing:{user}"));
        {
            let _processing = processing.lock().await;
            let mut current = store
                .read_personal_stand_in(user, &self.device_id)
                .map_err(settings_error)?;
            if current["version"] != *version
                || self
                    .ordered_connection_mut(&mut current, role_id, pending)
                    .is_none()
            {
                return Ok(None);
            }
            self.verify_local_stand_in_owner(user)?;
        }
        let mut prepared = pending.clone();
        if let Err(error) = self.apply_git_binding_change(&mut prepared, change).await {
            self.apply_ordered_boundary_result(store, user, role_id, pending, version, Err(error))
                .await?;
            return Ok(None);
        }
        let _processing = processing.lock().await;
        self.record_ordered_git_binding(store, user, role_id, pending, &prepared)
    }

    // The Git lock serializes receiver mutations. Only recording the result needs
    // the processing lock, and the profile may have stopped in the meantime.
    fn record_ordered_git_binding(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role_id: &Value,
        pending: &Value,
        prepared: &Value,
    ) -> Result<Option<(Value, Value)>, AppIpcError> {
        let settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let owner = self.verify_local_stand_in_owner(user);
        let role_index = settings["roles"]
            .as_array()
            .and_then(|roles| roles.iter().position(|role| role["id"] == *role_id));
        let role = if role_id == "@primary" {
            settings.get("primary")
        } else {
            role_index.map(|index| &settings["roles"][index])
        };
        let grant = role
            .filter(|role| self.stand_in_role_runs_here(role))
            .and_then(|role| role["connections"].as_array())
            .and_then(|connections| {
                connections.iter().enumerate().find(|(_, source)| {
                    // A subsequent resume can restamp time-based grants.
                    let mut expected = pending.clone();
                    expected["enabledAfter"] = source["enabledAfter"].clone();
                    **source == expected
                })
            });
        if let Some((index, source)) = grant.filter(|_| owner.is_ok()) {
            let mut bound = prepared.clone();
            bound["enabledAfter"] = source["enabledAfter"].clone();
            let version = &settings["version"];
            match store.save_stand_in_receiver_binding(user, role_index, index, version, &bound) {
                Ok(true) => {
                    let active = settings["lifecycle"]["status"].is_null()
                        && role.is_some_and(|role| role["enabled"] == true);
                    return Ok(active.then(|| (bound, version.clone())));
                }
                Ok(false) => {}
                Err(error) => {
                    store
                        .queue_unbound_git_connection(user, prepared)
                        .map_err(settings_error)?;
                    return Err(settings_error(error));
                }
            }
        }

        store
            .queue_unbound_git_connection(user, prepared)
            .map_err(settings_error)?;
        owner?;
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
    ) -> Result<(), AppIpcError> {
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
                return Ok(());
            }
            settings["version"].clone()
        };
        match result {
            Ok(boundary) => {
                store
                    .save_stand_in_ordered_boundary(
                        user,
                        role_id.as_str().unwrap_or_default(),
                        pending,
                        &version,
                        boundary,
                    )
                    .map_err(settings_error)?;
            }
            Err(error) => {
                let state = read_collection_state(store, user, pending)?;
                save_collection_result(store, user, pending, &version, &state, Err(error))?;
            }
        }
        Ok(())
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

#[cfg(test)]
mod tests;
