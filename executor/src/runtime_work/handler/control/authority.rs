// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::turns::{ControlAccountScope, StandInPermissionSource};
use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ControlOperationAuthority {
    ScopedConnectionEvents,
    Personal,
    DirectRead,
    DirectConfiguration,
}

impl ControlOperationAuthority {
    pub(super) fn desktop_scope(
        self,
        context: &ControlContext,
        caller: &RuntimeTaskLink,
    ) -> Option<ControlAccountScope> {
        let handle = &caller.runtime_handle;
        let request = &context.request;
        let user = request.extra.get("user_id")?.as_i64()?;
        if handle["executionRequest"]["user_id"] != user {
            return None;
        }
        // A saved grant is bound to its original account. A direct turn can
        // authorize a read independently, but cannot create or replace a grant.
        if let Some(value) = handle.get("personalRuntimeControlScope") {
            let StandInPermissionSource::ControlSavedTask(scope) =
                StandInPermissionSource::from_queued_value(Some(value))
            else {
                return None;
            };
            return (handle["personalRuntimeControl"] == true && scope.user == user)
                .then_some(scope);
        }
        if self == Self::DirectRead
            && context.task_authority.is_none()
            && request.direct_owner_id == Some(user)
            && super::super::runtime_rpc::matching_task_owner(request, caller) == Some(user)
        {
            return ControlAccountScope::new(user);
        }
        None
    }
}

fn matches_event_grant(context: &ControlContext, link: &RuntimeTaskLink) -> bool {
    let saved = &link.runtime_handle["executionRequest"];
    let grant = context.request.extra.get("standInDelegation");
    if grant != saved.get("standInDelegation") {
        return false;
    }
    let Some(grant) = grant else {
        return true;
    };
    // A coordinator delegates to its own conversation. Never interpret a
    // different delegation as a grant for general connection events.
    let origin = &link.runtime_handle["origin"];
    origin["type"] == "project_coordinator"
        && origin["initiatedBy"] == "project_coordinator"
        && origin["deviceId"] == context.device_id
        && context.request.extra.get("origin") == Some(origin)
        && origin["userId"].as_i64().is_some_and(|user| {
            user >= 0
                && *grant
                    == json!({
                        "sourceTaskId":context.task_id,"userId":user,"askBeforeAct":true
                    })
        })
}

impl RuntimeWorkRpcHandler {
    pub(super) fn validate_control_context(
        &self,
        context: &ControlContext,
    ) -> Result<(), AppIpcError> {
        self.validate_control_origin(context, false)
    }

    pub(super) fn validate_connection_events_context(
        &self,
        context: &ControlContext,
    ) -> Result<(), AppIpcError> {
        self.validate_control_authority(context, ControlOperationAuthority::ScopedConnectionEvents)
    }

    pub(super) fn validate_control_origin(
        &self,
        context: &ControlContext,
        configuring: bool,
    ) -> Result<(), AppIpcError> {
        self.validate_control_authority(
            context,
            if configuring {
                ControlOperationAuthority::DirectConfiguration
            } else {
                ControlOperationAuthority::Personal
            },
        )
    }

    pub(super) fn validate_control_authority(
        &self,
        context: &ControlContext,
        required: ControlOperationAuthority,
    ) -> Result<(), AppIpcError> {
        let valid_request = match required {
            ControlOperationAuthority::ScopedConnectionEvents => {
                context.matches_connection_events_request()
            }
            ControlOperationAuthority::Personal => context.matches_request(),
            ControlOperationAuthority::DirectRead
            | ControlOperationAuthority::DirectConfiguration => {
                context.matches_request()
                    && workbench_control::direct_configuration_request(&context.request)
            }
        };
        if context.device_id != self.device_id || !valid_request {
            return Err(AppIpcError::new(
                "permission_denied",
                "Invalid personal control context",
            ));
        }
        let restricted = self
            .store
            .read_retained_task(&context.task_id, |link| {
                if required == ControlOperationAuthority::ScopedConnectionEvents {
                    let saved = &link.runtime_handle["executionRequest"];
                    let ci_only = context.ci_only();
                    let matches = if ci_only {
                        connection_events::ci::matches_ci_delegation(&context.request, saved)
                    } else {
                        matches_event_grant(context, link)
                    };
                    return !matches
                        || workbench_control::delegated_ci_origin(&link.runtime_handle["origin"])
                            != ci_only;
                }
                use crate::runtime_work::util::{
                    external_work_kind_from_origin, saved_execution_origin,
                };
                let (origin, delegated_or_scheduled) = saved_execution_origin(&link.runtime_handle);
                if matches!(
                    required,
                    ControlOperationAuthority::DirectRead
                        | ControlOperationAuthority::DirectConfiguration
                ) {
                    let execution = link
                        .runtime_handle
                        .get("executionRequest")
                        .or_else(|| link.runtime_handle.get("execution_request"));
                    return !workbench_control::direct_configuration_origin(origin, |key| {
                        execution.is_some_and(|value| value.get(key).is_some())
                    }) || external_work_kind_from_origin(origin, delegated_or_scheduled)
                        .is_some();
                }
                workbench_control::restricted_control(
                    origin,
                    external_work_kind_from_origin(origin, delegated_or_scheduled),
                )
            })
            .ok_or_else(|| {
                AppIpcError::new("not_found", "Calling conversation no longer exists")
            })?;
        if restricted {
            return Err(AppIpcError::new(
                "permission_denied",
                "Restricted executions cannot control personal conversations",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{context_for_device, seed};
    use super::*;

    #[test]
    fn project_coordinator_can_only_use_its_own_event_grant() {
        let _guard = crate::test_env::lock();
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _home = super::super::tests::EnvGuard::home(root.path().to_str().unwrap());
            let handler = RuntimeWorkRpcHandler::new("control-test-device", "unused");
            let mut link = seed(&handler, "caller");
            link.runtime_handle["origin"] = json!({
                "type":"project_coordinator","initiatedBy":"project_coordinator","userId":7,
                "deviceId":handler.device_id,"cloudProjectId":"project","projectStore":"local","groupId":"group"
            });
            link.runtime_handle["executionRequest"]["user_id"] = json!(7);
            link.runtime_handle["executionRequest"]["standInDelegation"] =
                json!({"sourceTaskId":"caller","userId":7,"askBeforeAct":true});
            let context_for = |link: &RuntimeTaskLink| {
                handler.store.upsert_task(link.clone());
                let mut request = runtime_event_request_from_link(link);
                crate::runtime_work::api_context::inject_current_session(&mut request, &handler.device_id,"caller");
                ControlContext::for_connection_events(&request).unwrap()
            };
            let context = context_for(&link);
            assert!(!context.allows_personal_control());
            assert_eq!(handler.control_operation(&context, "list_conversations", json!({})).await.unwrap_err().code,"permission_denied");
            let resources = handler.control_operation(&context, "list_connection_event_resources",
                json!({"provider_id":"wework/timer","kind":"delay","query":"5"})).await.unwrap();
            let armed = handler.control_operation(&context, "subscribe_connection_events", json!({
                "subscription_key":"coordinator","source":resources["items"][0],"continuation":"Continue"
            })).await.unwrap();
            assert_eq!(armed["subscription"]["status"], "armed");
            let list = "list_connection_event_subscriptions";
            let page = handler.control_operation(&context, list, json!({})).await.unwrap();
            assert_eq!(page["items"][0]["subscription_key"], "coordinator");
            let cancelled = handler.control_operation(&context, "cancel_connection_event_subscription",
                json!({"subscription_key":"coordinator"})).await.unwrap();
            assert_eq!(cancelled["subscription"]["status"], "cancelled");
            let mut changed = context.clone();
            changed.request.extra.get_mut("origin").unwrap()["groupId"] = json!("another");
            assert_eq!(handler.control_operation(&changed, list, json!({})).await.unwrap_err().code, "permission_denied");
            link.runtime_handle["executionRequest"]["standInDelegation"]["sourceTaskId"] = json!("another");
            let foreign = context_for(&link);
            assert_eq!(handler.control_operation(&foreign, list, json!({})).await.unwrap_err().code, "permission_denied");
        });
    }

    #[tokio::test]
    async fn scheduled_or_assistant_turn_cannot_reuse_an_owners_configuration_authority() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("control-authority-test-device", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let caller = context_for_device(&handler.device_id, "owner");
        let mut saved = seed(&handler, "owner");
        assert!(handler.validate_control_origin(&caller, true).is_ok());
        for metadata in [
            json!({"origin":{"type":"stand_in_identity","initiatedBy":"stand_in_identity"}}),
            json!({"executionRequest":{"automation_info":{"id":"review"}}}),
            json!({"execution_request":{"standInSchedule":{"runId":"run"}}}),
            json!({"origin":{"type":"issue_dispatch","humanAssignmentId":"owner","cloudProjectId":"project","loopItemId":"issue"}}),
        ] {
            saved.runtime_handle = metadata;
            handler.store.upsert_task(saved.clone());
            for (name, args) in [
                (
                    "run_conversation_supervisor_now",
                    json!({"conversation_id":"example"}),
                ),
                (
                    "set_conversation_goal",
                    json!({"conversation_id":"example","objective":"Review"}),
                ),
                (
                    "set_conversation_supervisor",
                    json!({"conversation_id":"example","model":"example","mode":"suggest","interval_seconds":60}),
                ),
                ("get_workbench_settings", json!({})),
                (
                    "update_workbench_settings",
                    json!({"scope":"runtime","patch":{"maxConcurrentTasks":1}}),
                ),
                ("list_assistants", json!({})),
                ("list_assistant_schedules", json!({"role_id":"example"})),
            ] {
                let error = handler
                    .control_operation(&caller, name, args)
                    .await
                    .unwrap_err();
                assert_eq!(error.code, "permission_denied");
            }
            assert!(handler.validate_control_origin(&caller, true).is_err());
        }
    }
}
