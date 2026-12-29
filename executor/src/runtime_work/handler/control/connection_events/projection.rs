//! Keep the task view in step with the event journal under the task projection lock.
use super::*;

pub(super) enum TaskProjection {
    Full(Value),
    Reload,
    Remove { sibling: String },
    Unchanged,
}

impl RuntimeWorkRpcHandler {
    // Health updates do not change the set of waits. Never overwrite a
    // concurrent capture, cancellation or replacement with this snapshot.
    pub(super) fn stage_ci_observation(
        &self,
        id: &str,
        previous: Value,
        record: Value,
        project: &mut bool,
    ) -> Result<(), AppIpcError> {
        let task = previous["task_id"]
            .as_str()
            .ok_or_else(ci::projection_error)?;
        if previous != record {
            let _projection = event_store::lock_projection(task);
            event_store::update(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", id),
                |state| {
                    if state["operations"][id] == previous {
                        state["operations"][id] = record;
                    }
                    Ok(())
                },
            )?;
            *project = true;
        } else {
            self.mark_ci_projection_if_stale(task, id, &previous, project);
        }
        Ok(())
    }

    // A journal write may have survived an interrupted task write. Verify just
    // this wait against the live projection before scheduling a full repair.
    pub(super) fn mark_ci_projection_if_stale(
        &self,
        task: &str,
        id: &str,
        record: &Value,
        project: &mut bool,
    ) {
        if *project {
            return;
        }
        let (Some(binding), Some(key)) = (
            record["ci_binding"].as_str(),
            record["subscription_key"].as_str(),
        ) else {
            *project = true;
            return;
        };
        let visible = public_subscription(record);
        *project = self.store.read_loaded_task(task, |link| {
            link.runtime_handle["delegatedCiWait"][binding][id] == true
                && link.projected_ci_subscription(key) == Some(&visible)
        }) != Some(true);
    }

    pub(super) fn cancellation_projection(
        &self,
        id: &str,
        previous: &Value,
        record: &Value,
        sibling: Option<String>,
    ) -> Option<TaskProjection> {
        let task = record["task_id"].as_str()?;
        let key = record["subscription_key"].as_str()?;
        let binding = record["ci_binding"].as_str()?;
        if previous["wait_for_event"] != true
            || previous["ci_binding"] != binding
            || previous["task_id"] != task
            || previous["subscription_key"] != key
            || self.subscription_id(task, key) != id
        {
            return None;
        }
        match sibling {
            Some(sibling)
                if !self.store.uses_legacy_storage()
                    && matches!(
                        previous["status"].as_str(),
                        Some("preparing" | "armed" | "pending")
                    ) =>
            {
                Some(TaskProjection::Remove { sibling })
            }
            // A cloud acknowledgement after the local removal has no visible effect.
            None if previous["status"] == "cancelled"
                && self.store.read_loaded_task(task, |link| {
                    link.runtime_handle["delegatedCiWait"][binding]
                        .get(id)
                        .is_none()
                }) == Some(true) =>
            {
                Some(TaskProjection::Unchanged)
            }
            _ => None,
        }
    }

    pub(super) fn apply_task_projection(
        &self,
        projection: &event_store::ProjectionGuard<'_>,
        update: TaskProjection,
        id: &str,
        record: &Value,
    ) -> Result<bool, AppIpcError> {
        let task = projection.task;
        let full = match update {
            TaskProjection::Full(full) => full,
            TaskProjection::Reload => {
                event_store::read_task_projection(&self.event_subscription_path(), projection)?
            }
            TaskProjection::Unchanged => return Ok(true),
            TaskProjection::Remove { sibling } => {
                let binding = record["ci_binding"]
                    .as_str()
                    .ok_or_else(ci::projection_error)?;
                let key = record["subscription_key"]
                    .as_str()
                    .ok_or_else(ci::projection_error)?;
                if self
                    .store
                    .remove_ci_wait(task, binding, id, key, &sibling)
                    .map_err(|_| ci::projection_error())?
                {
                    emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
                    return Ok(true);
                }
                // A journaled wait can be missing from an interrupted task write.
                // Reconcile before acknowledging that cancellation.
                event_store::read_task_projection(&self.event_subscription_path(), projection)?
            }
        };
        Ok(self.project_task_connection_subscriptions(projection, full))
    }

    pub(super) fn reconcile_task_projection(
        &self,
        projection: &event_store::ProjectionGuard<'_>,
    ) -> Result<(), AppIpcError> {
        let state = event_store::read_task_projection(&self.event_subscription_path(), projection)?;
        self.project_task_connection_subscriptions(projection, state)
            .then_some(())
            .ok_or_else(ci::projection_error)
    }

    pub(super) fn project_task_connection_subscriptions(
        &self,
        projection: &event_store::ProjectionGuard<'_>,
        mut projected: Value,
    ) -> bool {
        let task = projection.task;
        let Value::Object(mut operations) = projected["operations"].take() else {
            unreachable!("event subscription projection always contains operations");
        };
        let mut waits = serde_json::Map::new();
        let mut wait_seqs = serde_json::Map::new();
        for (id, record) in &mut operations {
            let seq = record
                .as_object_mut()
                .and_then(|fields| fields.remove("ci_wait_seq"))
                .and_then(|value| value.as_u64())
                .unwrap_or(0);
            if let Some(Value::String(scope)) = record
                .as_object_mut()
                .and_then(|fields| fields.remove("ci_binding"))
            {
                if record["wait_for_event"] == true
                    && matches!(
                        record["status"].as_str(),
                        Some("preparing" | "armed" | "pending")
                    )
                {
                    // A native turn can finish while a journal write is in flight.
                    // Bind its result to the immutable subscriptions it actually saw.
                    let entry = wait_seqs.entry(scope.clone()).or_insert_with(|| json!(0));
                    if seq > entry.as_u64().unwrap_or(0) {
                        *entry = json!(seq);
                    }
                    waits.entry(scope).or_insert_with(|| json!({}))[id.as_str()] = json!(true);
                }
            }
        }
        let subscriptions = Value::Array(
            crate::runtime_work::response::task_connection_subscriptions(operations.values()),
        );
        let mut changed = false;
        let persisted = self.store.update_task_without_snapshot(task, |link| {
            // Native completion may arrive after the projection removed the
            // final wait. Only the command that saw that closure is affected.
            if link
                .runtime_handle
                .get("delegatedCiWait")
                .is_some_and(|previous| {
                    ci::binding(link).is_some_and(|scope| {
                        scope.as_str().is_some_and(|key| {
                            previous[key].is_object() && !waits.contains_key(key)
                        })
                    })
                })
            {
                link.runtime_handle["delegatedCiClosedCommand"] =
                    link.runtime_handle["executionRequest"]["runtime_command_id"].clone();
            }
            if !waits.is_empty() {
                link.runtime_handle["delegatedCiWait"] = Value::Object(waits);
                link.runtime_handle["delegatedCiWaitSeq"] = Value::Object(wait_seqs);
            } else if let Some(handle) = link.runtime_handle.as_object_mut() {
                handle.remove("delegatedCiWait");
                handle.remove("delegatedCiWaitSeq");
            }
            if link.runtime_handle["connectionEventSubscriptions"] != subscriptions {
                link.runtime_handle["connectionEventSubscriptions"] = subscriptions;
                changed = true;
            }
        });
        if changed && persisted.is_some() {
            emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
        }
        persisted.is_some()
    }
}
