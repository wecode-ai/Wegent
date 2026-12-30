use super::*;
use crate::protocol::{StandInCommandApproval, StandInPermissionMode, StandInTaskPermissions};
use crate::runtime_work::automations::ConversationMode;

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_schedule(
        &self,
        context: &ControlContext,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        let payload = json!({"automationId":args["automation_id"],"enabled":args["enabled"]});
        let result = match operation {
            "list_automations" => self.list_automations().await,
            "get_automation" => self.get_automation(payload).await,
            "delete_automation" => self.delete_automation(payload).await,
            "toggle_automation" => self.toggle_automation(payload).await,
            "run_automation" => self.run_automation_now(payload).await,
            "list_automation_runs" => self.list_automation_runs(payload).await,
            "create_automation" => {
                let source = if let Some(conversation) = args.get("conversation_id") {
                    self.control_target(&json!({"conversation_id":conversation}))?
                } else {
                    self.store.get_task(&context.task_id).ok_or_else(|| {
                        AppIpcError::new("not_found", "Source conversation not found")
                    })?
                };
                self.authorize_control_target(context, &source).await?;
                if cloud_bound(&source) || restricted_execution(&source) {
                    return Err(AppIpcError::new(
                        "project_automation_required",
                        "Personal automation requires an unrestricted personal source conversation",
                    ));
                }
                self.create_automation(json!({"id":"","version":0,"name":args["name"],"prompt":args["prompt"],
                    "schedule":args["schedule"],"timezone":args["timezone"],"enabled":args.get("enabled").cloned().unwrap_or(json!(true)),
                    "conversationMode":args.get("conversation_mode").cloned().unwrap_or(json!("independent")),
                    "taskRequest":{"type":"wework_control","sourceTaskId":source.local_task_id},"taskPayload":{},"createdAt":chrono::Utc::now(),"updatedAt":chrono::Utc::now()})).await
            }
            "update_automation" => {
                let id = args["automation_id"].as_str().unwrap();
                let automation = self
                    .automation_store
                    .get(id)
                    .ok_or_else(|| AppIpcError::new("not_found", "Automation not found"))?;
                let mut value = serde_json::to_value(automation)
                    .map_err(|_| AppIpcError::new("invalid_configuration", "Invalid automation"))?;
                value["version"] = args["version"].clone();
                for key in ["name", "prompt", "schedule", "timezone", "enabled"] {
                    if let Some(field) = args.get(key) {
                        value[key] = field.clone();
                    }
                }
                self.update_automation(value).await
            }
            _ => Err(AppIpcError::new(
                "not_found",
                "Unknown automation operation",
            )),
        }?;
        Ok(public_automation_result(result))
    }

    pub(in crate::runtime_work::handler) async fn control_automation_payload(
        &self,
        automation: &crate::runtime_work::automations::Automation,
    ) -> Result<Value, AppIpcError> {
        let task = automation.task_request["sourceTaskId"]
            .as_str()
            .ok_or_else(|| {
                AppIpcError::new(
                    "invalid_configuration",
                    "Automation source conversation is missing",
                )
            })?;
        let link = self.store.get_task(task).ok_or_else(|| {
            AppIpcError::new(
                "not_found",
                "Automation source conversation no longer exists",
            )
        })?;
        if cloud_bound(&link) || restricted_execution(&link) {
            return Err(AppIpcError::new(
                "permission_denied",
                "Personal automation cannot inherit restricted execution authority",
            ));
        }
        let mut payload = self
            .control_execution_payload(&link, &automation.prompt, &uuid::Uuid::new_v4().to_string())
            .await?;
        payload["title"] = json!(automation.name);
        if matches!(automation.conversation_mode, ConversationMode::Independent) {
            self.limit_standalone_schedule(&link, &mut payload).await?;
        }
        Ok(payload)
    }

    /// A standalone run leaves the assistant's identity behind, and saved assistant
    /// permissions only apply to tasks that keep it. Write the limit into the new
    /// task's own launch settings instead.
    async fn limit_standalone_schedule(
        &self,
        source: &RuntimeTaskLink,
        payload: &mut Value,
    ) -> Result<(), AppIpcError> {
        let origin = &source.runtime_handle["origin"];
        if !crate::runtime_work::is_stand_in_origin(origin) {
            return Ok(());
        }
        if !is_codex_runtime(&source.runtime) {
            // Only Codex applies these launch settings to an ordinary task.
            return Err(AppIpcError::new(
                "unsupported_runtime",
                "Standalone assistant schedules are only supported by the Codex runtime",
            ));
        }
        let connection = match origin["userId"].as_i64().filter(|user| *user > 0) {
            Some(user) => {
                let connection = self.require_runtime_connection()?;
                Some(self.verify_role_grant_connection(&connection, user).await?)
            }
            None => None,
        };
        let grant = self
            .inherited_task_permissions(source, connection.as_ref())
            .await?
            .permissions;
        apply_standalone_limit(payload, grant)
    }
}

fn public_automation_result(mut value: Value) -> Value {
    fn sanitize(value: &mut Value) {
        match value {
            Value::Object(object) => {
                for key in ["taskPayload", "continuationPayload", "taskRequest"] {
                    object.remove(key);
                }
                for child in object.values_mut() {
                    sanitize(child);
                }
            }
            Value::Array(items) => {
                for child in items {
                    sanitize(child);
                }
            }
            _ => {}
        }
    }
    sanitize(&mut value);
    value
}

/// Keep the narrowest of the assistant's saved permission and its current selection.
/// A send stores the selection and the request separately, so read both.
fn apply_standalone_limit(
    payload: &mut Value,
    grant: StandInTaskPermissions,
) -> Result<(), AppIpcError> {
    use StandInCommandApproval::{AutomaticConfirmed, Manual};
    use StandInPermissionMode::{ReadOnly, WorkspaceWrite};

    let invalid = || {
        AppIpcError::new(
            "invalid_configuration",
            "The assistant's saved model selection is invalid",
        )
    };
    let options = match payload.get("modelSelection") {
        None | Some(Value::Null) => None,
        Some(selection) => match &selection.as_object().ok_or_else(invalid)?.get("options") {
            None | Some(Value::Null) => Some(Map::new()),
            Some(options) => Some(options.as_object().ok_or_else(invalid)?.clone()),
        },
    };
    let request = payload["executionRequest"]
        .as_object_mut()
        .ok_or_else(invalid)?;
    let option = |name: &str| options.as_ref()?.get(name)?.as_str();
    let selected = [
        request
            .get("runtime_permission_profile")
            .or_else(|| request.get("runtimePermissionProfile"))
            .and_then(Value::as_str),
        option("permissionMode").or_else(|| option("permission_mode")),
    ];
    let has = |names: [&str; 2]| selected.iter().flatten().any(|mode| names.contains(mode));
    let (mode, profile) = if grant.permission_mode == ReadOnly
        || has(["read-only", CODEX_READ_ONLY_PERMISSION_PROFILE])
    {
        ("read-only", CODEX_READ_ONLY_PERMISSION_PROFILE)
    } else if grant.permission_mode == WorkspaceWrite
        || has(["workspace-write", CODEX_WORKSPACE_PERMISSION_PROFILE])
    {
        ("workspace-write", CODEX_WORKSPACE_PERMISSION_PROFILE)
    } else {
        ("full-access", CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE)
    };
    let approvals = [
        request
            .get("runtime_command_approval")
            .and_then(Value::as_str),
        option("commandApproval"),
    ];
    let approval = if grant.command_approval == Some(Manual) || approvals.contains(&Some("manual"))
    {
        "manual"
    } else if mode == "full-access"
        && grant.command_approval == Some(AutomaticConfirmed)
        && approvals.contains(&Some("automatic"))
        && approvals.iter().flatten().all(|mode| *mode == "automatic")
    {
        "automatic"
    } else {
        "ai"
    };
    request.remove("runtimePermissionProfile");
    request.insert("runtime_permission_profile".into(), json!(profile));
    request.insert("runtime_command_approval".into(), json!(approval));
    // Task creation reads the selection again, so both must agree.
    if let Some(mut options) = options {
        options.remove("permission_mode");
        options.insert("permissionMode".into(), json!(mode));
        options.insert("commandApproval".into(), json!(approval));
        payload["modelSelection"]["options"] = Value::Object(options);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_limit_keeps_the_narrower_permission_and_approval() {
        use StandInCommandApproval::{Ai, AutomaticConfirmed, Manual};
        use StandInPermissionMode::{FullAccess, ReadOnly, WorkspaceWrite};
        for (grant, approval, selected, chosen, mode, profile, expected) in [
            (
                ReadOnly,
                None,
                "full-access",
                "automatic",
                "read-only",
                ":read-only",
                "ai",
            ),
            (
                WorkspaceWrite,
                Some(Ai),
                "full-access",
                "ai",
                "workspace-write",
                ":workspace",
                "ai",
            ),
            (
                FullAccess,
                Some(Ai),
                "read-only",
                "ai",
                "read-only",
                ":read-only",
                "ai",
            ),
            (
                FullAccess,
                Some(AutomaticConfirmed),
                "workspace-write",
                "automatic",
                "workspace-write",
                ":workspace",
                "ai",
            ),
            (
                FullAccess,
                Some(AutomaticConfirmed),
                "full-access",
                "automatic",
                "full-access",
                ":danger-full-access",
                "automatic",
            ),
            (
                FullAccess,
                Some(AutomaticConfirmed),
                "full-access",
                "manual",
                "full-access",
                ":danger-full-access",
                "manual",
            ),
            (
                FullAccess,
                Some(Manual),
                "full-access",
                "automatic",
                "full-access",
                ":danger-full-access",
                "manual",
            ),
        ] {
            let selected_profile = match selected {
                "read-only" => ":read-only",
                "workspace-write" => ":workspace",
                _ => ":danger-full-access",
            };
            let mut payload = json!({
                "executionRequest":{"runtime_permission_profile":selected_profile,
                    "runtime_command_approval":chosen},
                "modelSelection":{"modelName":"m","options":{
                    "permissionMode":selected,"commandApproval":chosen,"reasoning":"low"}},
            });
            apply_standalone_limit(
                &mut payload,
                StandInTaskPermissions {
                    permission_mode: grant,
                    command_approval: approval,
                },
            )
            .unwrap();
            assert_eq!(
                payload,
                json!({
                    "executionRequest":{"runtime_permission_profile":profile,
                        "runtime_command_approval":expected},
                    "modelSelection":{"modelName":"m","options":{
                        "permissionMode":mode,"commandApproval":expected,"reasoning":"low"}},
                })
            );
        }
    }

    #[test]
    fn standalone_limit_uses_the_narrower_half_of_an_interrupted_send_and_rejects_bad_options() {
        let grant = StandInTaskPermissions {
            permission_mode: StandInPermissionMode::FullAccess,
            command_approval: Some(StandInCommandApproval::AutomaticConfirmed),
        };
        for (profile, approval, options) in [
            (
                ":danger-full-access",
                "automatic",
                json!({"permissionMode":"read-only","commandApproval":"manual"}),
            ),
            (
                ":read-only",
                "manual",
                json!({"permissionMode":"full-access","commandApproval":"automatic"}),
            ),
        ] {
            let mut payload = json!({
                "executionRequest":{"runtime_permission_profile":profile,
                    "runtime_command_approval":approval},
                "modelSelection":{"modelName":"m","options":options},
            });
            apply_standalone_limit(&mut payload, grant).unwrap();
            assert_eq!(
                payload["executionRequest"],
                json!({"runtime_permission_profile":":read-only","runtime_command_approval":"manual"})
            );
            assert_eq!(
                payload["modelSelection"]["options"],
                json!({"permissionMode":"read-only","commandApproval":"manual"})
            );
        }
        for selection in [
            json!("model"),
            json!({"options":"fast"}),
            json!({"options":[]}),
        ] {
            let mut payload = json!({"executionRequest":{},"modelSelection":selection});
            assert_eq!(
                apply_standalone_limit(&mut payload, grant)
                    .unwrap_err()
                    .code,
                "invalid_configuration"
            );
        }
    }
}
