//! Persist ordered receiver bindings independently of intake readiness.
use super::*;
use crate::runtime_work::git_connections;

impl RuntimeWorkRpcHandler {
    pub(super) async fn poll_ordered_connection_activations(
        &self,
        profiles: &[Value],
    ) -> Result<(), AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        for settings in profiles {
            let user = settings["userId"].as_i64().unwrap_or_default();
            for role in stand_in_identities(settings) {
                if !self.stand_in_role_runs_here(&role) {
                    continue;
                }
                for source in pending_ordered_sources(&role) {
                    if let Err(error) = self
                        .reconcile_ordered_connection(&store, user, &role["id"], source)
                        .await
                    {
                        log_executor_event(
                            "Stand-in source reconciliation deferred",
                            &[("code", error.code)],
                        );
                    }
                }
            }
        }
        Ok(())
    }

    async fn reconcile_ordered_connection(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role_id: &Value,
        pending: &Value,
    ) -> Result<(), AppIpcError> {
        let needs_binding = source_provider(pending).starts_with(git_connections::PACKAGE)
            && git_connections::uses_webhook(pending)
            && (pending["pendingTakeover"] == true || !pending["subscriptionId"].is_string());
        let mut settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let mut version = settings["version"].clone();
        if self
            .ordered_connection_mut(&mut settings, role_id, pending)
            .is_none()
        {
            return Ok(());
        }
        self.verify_local_stand_in_owner(user)?;
        let state = read_collection_state(store, user, pending)?;
        if collection_retry_pending(&state, &version) {
            return Ok(());
        }
        let mut pending = pending.clone();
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
        let mut settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let owner = self.verify_local_stand_in_owner(user);
        let grant = self
            .ordered_role_mut(&mut settings, role_id)
            .and_then(|role| role["connections"].as_array_mut())
            .and_then(|connections| {
                connections.iter_mut().find(|source| {
                    // A subsequent resume can restamp time-based grants.
                    let mut expected = pending.clone();
                    expected["enabledAfter"] = source["enabledAfter"].clone();
                    **source == expected
                })
            });
        if let Some(source) = grant.filter(|_| owner.is_ok()) {
            *source = prepared.clone();
            let mut saved = match store.save_personal_stand_in(user, &self.device_id, settings) {
                Ok(saved) => saved,
                Err(error) => {
                    store
                        .queue_unbound_git_connection(user, prepared)
                        .map_err(settings_error)?;
                    return Err(settings_error(error));
                }
            };
            if saved["lifecycle"]["status"].is_null() {
                let version = saved["version"].clone();
                let source = self
                    .ordered_role_mut(&mut saved, role_id)
                    .filter(|role| role["enabled"] == true)
                    .and_then(|role| stand_in_collection_connection(role, prepared))
                    .cloned();
                return Ok(source.map(|source| (source, version)));
            }
            return Ok(None);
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
        let mut settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if settings["version"] != *version {
            return Ok(());
        }
        let Some(source) = self.ordered_connection_mut(&mut settings, role_id, pending) else {
            return Ok(());
        };
        self.verify_local_stand_in_owner(user)?;
        match result {
            Ok(boundary) => {
                source["boundary"] = boundary;
                source.as_object_mut().unwrap().remove("resumePending");
                store
                    .save_personal_stand_in(user, &self.device_id, settings)
                    .map_err(settings_error)?;
            }
            Err(error) => {
                let state = read_collection_state(store, user, source)?;
                save_collection_result(store, user, source, version, &state, Err(error))?;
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
