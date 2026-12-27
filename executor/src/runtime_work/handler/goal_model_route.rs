// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::{
    agents::{model_gateway, ModelActionRegistration},
    server::local_model_proxy::GatewayCredentials,
};

pub(super) struct PreparedGoalRoute {
    generation: u64,
    revision: u64,
    previous: Option<ModelActionRegistration>,
}

struct PendingGoalResume<'a> {
    handler: &'a RuntimeWorkRpcHandler,
    thread_id: &'a str,
    task_id: &'a str,
    prepared: Option<PreparedGoalRoute>,
}

impl Drop for PendingGoalResume<'_> {
    fn drop(&mut self) {
        // A failed or cancelled resume may still deliver native activation later.
        if let Some(prepared) = self.prepared.take() {
            self.handler.rollback_goal_model_route(
                self.thread_id,
                self.task_id,
                Some(prepared),
                None,
            );
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn model_gateway_credentials(
        &self,
        local_task_id: &str,
        request: &mut ExecutionRequest,
        restore_saved_profile: bool,
    ) -> Result<Option<GatewayCredentials>, String> {
        let saved = self
            .store
            .read_task(local_task_id, |link| link.gateway_binding.clone())
            .flatten();
        let Some((credentials, binding)) = model_gateway::credentials(
            &self.backend_connection,
            request,
            saved.as_ref(),
            restore_saved_profile,
        )
        .await?
        else {
            return Ok(None);
        };
        if saved.as_ref() != Some(&binding) {
            self.store
                .try_update_task(local_task_id, |link| {
                    store_runtime_execution_request(&mut link.runtime_handle, request);
                    link.gateway_binding = Some(binding);
                })
                .map_err(|error| {
                    format!("Could not save the verified model gateway binding: {error}")
                })?;
        }
        Ok(Some(credentials))
    }

    pub(super) async fn prepare_goal_model_route(
        &self,
        link: &RuntimeTaskLink,
        thread_id: &str,
        payload: &Value,
    ) -> Result<Option<PreparedGoalRoute>, AppIpcError> {
        // A live turn already owns its route and model selection.
        if payload
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("active")
            != "active"
            || self.is_active_local_task(&link.local_task_id)
            || self.native_task_holds_capacity(&link.local_task_id)
        {
            return Ok(None);
        }
        let mut request = runtime_model_request(link, payload)?;
        if payload.get("modelConfig").is_none() {
            if let Some(config) = self.runtime_model_config(&link.local_task_id) {
                request.model_config = config;
            }
        }
        crate::runtime_work::api_context::bind_task_identity(
            &mut request,
            &self.device_id,
            &link.local_task_id,
        );
        self.apply_backend_connection(&mut request);
        self.resolve_local_model_reference(&mut request, &link.local_task_id)?;
        let gateway_credentials = self
            .model_gateway_credentials(
                &link.local_task_id,
                &mut request,
                payload.get("modelConfig").is_none(),
            )
            .await
            .map_err(|error| AppIpcError::new("model_route_failed", error))?;
        self.register_thread_event_route(
            thread_id,
            link.local_task_id.clone(),
            request.clone(),
            false,
        );
        self.ensure_notification_router().await;
        self.resume_goal_model_route(link, thread_id, &request, gateway_credentials)
            .await
    }

    pub(super) async fn resume_goal_model_route(
        &self,
        link: &RuntimeTaskLink,
        thread_id: &str,
        request: &ExecutionRequest,
        gateway_credentials: Option<GatewayCredentials>,
    ) -> Result<Option<PreparedGoalRoute>, AppIpcError> {
        // Apply the execution profile while the Goal is still stopped. Otherwise
        // recovery reloads the passive history profile after activation and can
        // unload the native continuation that the mutation already started.
        let mut pending = PendingGoalResume {
            handler: self,
            thread_id,
            task_id: &link.local_task_id,
            prepared: None,
        };
        let thread_path = runtime_thread_path_from_link(link);
        self.codex_app_server
            .resume_thread_for_model_action(
                request,
                gateway_credentials,
                thread_id,
                thread_path.as_deref(),
                |registration| {
                    pending.prepared =
                        self.retain_goal_model_route(thread_id, &link.local_task_id, registration);
                },
            )
            .await
            .map_err(|error| AppIpcError::new("model_route_failed", error))?;
        Ok(pending.prepared.take())
    }

    pub(super) fn retain_goal_model_route(
        &self,
        thread_id: &str,
        task_id: &str,
        registration: Option<ModelActionRegistration>,
    ) -> Option<PreparedGoalRoute> {
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        let route = routing
            .routes
            .get_mut(thread_id)
            .filter(|route| route.local_task_id == task_id)?;
        // Native activation may outlive an ambiguous resume response.
        route.goal_route_revision = route.goal_route_revision.wrapping_add(1);
        Some(PreparedGoalRoute {
            generation: route.generation,
            revision: route.goal_route_revision,
            previous: std::mem::replace(&mut route.goal_model_route, registration),
        })
    }

    pub(super) fn rollback_goal_model_route(
        &self,
        thread_id: &str,
        task_id: &str,
        prepared: Option<PreparedGoalRoute>,
        completed_resume: Option<&goal_status::GoalStatusMutation>,
    ) {
        let Some(mut prepared) = prepared else { return };
        // Serialize the decision and swap with native status updates. A resume
        // without a receipt needs inference until native status settles.
        let status_guard = completed_resume.map(goal_status::GoalStatusMutation::lock_status);
        // The proxy transfers thread ownership before resume. An older token
        // may no longer be bound when the credential source changed.
        let keep_inference = self.store.read_loaded_task(task_id, |link| {
            (completed_resume.is_none() || link.goal_status.as_deref() == Some("active"))
                && codex_thread_id_from_link(link).as_deref() == Some(thread_id)
        }) == Some(true);
        let mut routing = self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned");
        let Some(route) = routing.routes.get_mut(thread_id) else {
            return;
        };
        // A new turn may already have taken ownership during resume.
        if route.local_task_id == task_id
            && route.generation == prepared.generation
            && route.goal_route_revision == prepared.revision
        {
            let inference = if keep_inference {
                route
                    .goal_model_route
                    .as_ref()
                    .and_then(ModelActionRegistration::inference_only)
            } else {
                None
            };
            // Drop the displaced registration only after both locks are released.
            let restored = inference.or_else(|| prepared.previous.take());
            let rejected = std::mem::replace(&mut route.goal_model_route, restored);
            drop(routing);
            drop(status_guard);
            drop(rejected);
        }
    }

    pub(super) fn release_goal_model_routes(&self, local_task_id: &str) {
        for route in self
            .thread_event_routing
            .lock()
            .expect("thread event routing lock should not be poisoned")
            .routes
            .values_mut()
        {
            if route.local_task_id == local_task_id {
                route.goal_route_revision = route.goal_route_revision.wrapping_add(1);
                route.goal_model_route = None;
            }
        }
    }
}
