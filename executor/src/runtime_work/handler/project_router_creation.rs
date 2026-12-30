//! Creation is a durable, replayable prerequisite of the existing dispatch command.
use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) async fn project_creation_effect(
        &self,
        store: &LocalTaskStore,
        target: &Value,
        batch: &Value,
        id: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        if !batch["creation"].is_object() || batch["creation"]["settled"] == true {
            return Ok(None);
        }
        match self
            .materialize_project_creation(store, target, batch, id)
            .await
        {
            Err(error) if matches!(error.code.as_str(), "stale_context" | "version_conflict") => {
                store
                    .reject_stale_project_creation(target, id)
                    .map_err(settings_error)?;
                Ok(None)
            }
            result => result,
        }
    }

    async fn materialize_project_creation(
        &self,
        store: &LocalTaskStore,
        target: &Value,
        batch: &Value,
        id: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        let context = self.current_project_router_context(target).await?;
        if context["project"]["version"] != batch["source"]["project"]["version"]
            || context["group"]["version"] != batch["source"]["group"]["version"]
        {
            return Err(AppIpcError::new(
                "stale_context",
                "Project or group changed before Issue creation",
            ));
        }
        let receipt = if target["projectStore"] == "cloud" {
            let project = target["projectId"].as_str().unwrap();
            let group = target["groupId"].as_str().unwrap();
            let creation = &batch["creation"];
            let input = json!({
                "batchId":id,"deviceId":self.cloud_device_id()?,"generation":target["binding"]["generation"],
                "projectVersion":context["project"]["version"],"groupVersion":context["group"]["version"],
                "title":creation["title"],"description":creation["description"],"acceptance":creation["acceptance"]
            });
            Some(
                self.project_coordination_http(
                    reqwest::Method::POST,
                    &format!("/v1/cloud-projects/{project}/coordinator-bindings/{group}/issues"),
                    Some(&input),
                )
                .await?,
            )
        } else {
            None
        };
        store
            .complete_project_creation(target, id, receipt.as_ref())
            .map_err(settings_error)
    }
}
