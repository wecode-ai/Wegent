//! Prepare the same authoritative Issue binding as the composer before dispatch.
use super::*;
use crate::task_runtime::{RuntimeTaskAddress, TaskRuntime};

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn control_prepare_creation_binding(
        &self,
        context: &ControlContext,
        args: &Value,
        intent: &mut Value,
    ) -> Result<Option<Value>, AppIpcError> {
        self.prepare_creation_binding(context, args, intent, false)
            .await
    }

    pub(super) async fn prepare_creation_binding(
        &self,
        context: &ControlContext,
        args: &Value,
        intent: &mut Value,
        use_backend_admission: bool,
    ) -> Result<Option<Value>, AppIpcError> {
        let Some(space) = args.get("project_space") else {
            return Ok(None);
        };
        let project = space["space_id"]
            .as_str()
            .ok_or_else(|| AppIpcError::new("invalid_creation_options", "Invalid Issue binding"))?;
        let item = space["item_id"].as_str();
        let local_space = space["store"] == "local";
        let mut binding = space.clone();
        if space["store"] == "cloud" {
            binding["store"] = json!("backend");
        }
        let remote_device = intent["deviceId"] != self.device_id;
        if local_space && remote_device {
            return Err(AppIpcError::new(
                "invalid_creation_options",
                "Local project spaces require their local executor",
            ));
        }
        if remote_device || (!local_space && use_backend_admission) {
            // Backend admission validates and writes the binding before either transport.
            intent["projectSpace"] = binding.clone();
        } else {
            self.control_bind_local_creation(context, intent, project, item, local_space)
                .await?;
        }
        intent["cloudProjectId"] = json!(project);
        intent["origin"] = json!({
            "type": if item.is_some() { "board_task" } else { "project_task" },
            "projectStore": if local_space { "local" } else { "cloud" },
            "cloudProjectId": project
        });
        if let Some(item) = item {
            intent["origin"]["loopItemId"] = json!(item);
        }
        Ok(Some(binding))
    }

    async fn control_bind_local_creation(
        &self,
        context: &ControlContext,
        intent: &Value,
        project: &str,
        item: Option<&str>,
        local_space: bool,
    ) -> Result<(), AppIpcError> {
        let address = json!({"deviceId":intent["deviceId"],"taskId":intent["taskId"],
            "taskTitle":intent["title"],"modelSelection":intent.get("modelSelection"),
            "executionContext":{"runtime":intent["runtime"],"workspacePath":intent.get("workspacePath")}});
        if local_space {
            let store =
                LocalTaskStore::open(self.task_store_path.as_ref()).map_err(binding_error)?;
            let runtime = TaskRuntime::new(store).map_err(binding_error)?;
            if let Some(item) = item {
                runtime
                    .get_task(project, item)
                    .await
                    .map_err(binding_error)?;
            }
            runtime
                .bind_task(
                    project,
                    item,
                    serde_json::from_value::<RuntimeTaskAddress>(address).map_err(|_| {
                        AppIpcError::new("invalid_creation_options", "Invalid Issue binding")
                    })?,
                    None,
                )
                .await
                .map_err(binding_error)?;
        } else {
            let path = if let Some(item) = item {
                let path = format!("/v1/loop-items/{}", segment(item));
                let issue = self
                    .control_http(context, reqwest::Method::GET, &path, None)
                    .await?;
                if issue["cloud_project_id"].as_str() != Some(project)
                    && issue["cloud_project_id"]
                        .as_u64()
                        .map(|id| id.to_string())
                        .as_deref()
                        != Some(project)
                {
                    return Err(AppIpcError::new(
                        "permission_denied",
                        "Issue does not belong to the selected project space",
                    ));
                }
                format!("{path}/tasks")
            } else {
                format!("/v1/cloud-projects/{}/tasks", segment(project))
            };
            self.control_backend(context, &path, address).await?;
        }
        Ok(())
    }

    pub(in crate::runtime_work::handler) async fn control_rollback_creation_binding(
        &self,
        context: &ControlContext,
        binding: Option<&Value>,
        device: &str,
        task: &str,
    ) -> Result<(), AppIpcError> {
        let Some(binding) = binding else {
            return Ok(());
        };
        let item = binding["item_id"].as_str();
        if binding["store"] == "local" {
            LocalTaskStore::open(self.task_store_path.as_ref())
                .map_err(binding_error)?
                .unbind_task(device, task, item)
                .map_err(binding_error)?;
        } else {
            let path = if binding["bindingId"].is_string() {
                // The receipt identifies the owner's exact binding even after project access changes.
                "/v1/runtime-tasks/cloud-context".to_owned()
            } else {
                item.map(|item| format!("/v1/loop-items/{}/tasks", segment(item)))
                    .unwrap_or_else(|| "/v1/runtime-tasks/cloud-context".into())
            };
            self.control_http(
                context,
                reqwest::Method::DELETE,
                &path,
                Some(json!({"deviceId":device,"taskId":task,"bindingId":binding["bindingId"]})),
            )
            .await?;
        }
        Ok(())
    }
}

fn segment(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn binding_error(error: crate::task_runtime::TaskRuntimeError) -> AppIpcError {
    AppIpcError::new("project_binding_failed", error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::handler::control::tests::context;

    #[tokio::test]
    async fn backend_project_space_sets_origin_and_passes_binding() {
        let handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        let arguments = json!({
            "project_space":{"space_id":"42","item_id":"ISSUE-1","store":"backend"}
        });
        for device in ["device", "remote"] {
            let mut intent = json!({"deviceId":device});
            let binding = handler
                .prepare_creation_binding(&context("caller"), &arguments, &mut intent, true)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(binding["space_id"], "42");
            assert_eq!(intent["cloudProjectId"], "42");
            assert_eq!(intent["origin"]["type"], "board_task");
            assert_eq!(intent["origin"]["loopItemId"], "ISSUE-1");
            assert_eq!(intent["projectSpace"]["store"], "backend");
        }
    }

    #[tokio::test]
    async fn backend_device_rejects_local_project_space() {
        let handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        let mut intent = json!({"deviceId":"remote"});
        let arguments = json!({
            "project_space":{"space_id":"local-space","store":"local"}
        });
        assert!(handler
            .control_prepare_creation_binding(&context("caller"), &arguments, &mut intent)
            .await
            .is_err());
    }
}
