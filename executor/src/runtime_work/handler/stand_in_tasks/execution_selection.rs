use super::*;
use crate::runtime_work::handler::stand_in_role_delegation::{
    delegation_metadata, denied, AssistantTaskReservation, ISSUE_GRANT, OWNER_GRANT,
};

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn resolve_assistant_task_model(
        &self,
        user: i64,
        name: &str,
        provider: Option<&str>,
        runtime: &str,
    ) -> Result<Value, AppIpcError> {
        let mut context = self.assistant_creation_context(user, "");
        context.use_runtime_backend =
            if let Some(connection) = self.backend_connection_snapshot()? {
                self.connected_runtime_user(&connection).await.ok() == Some(user)
            } else {
                false
            };

        let result = self
            .control_resolve_model(
                &context,
                &json!({"name":name,"runtime":runtime,"provider":provider}),
            )
            .await?;
        if result["resolution"] != "unique" || result["model"]["runtime"] != runtime {
            return Err(AppIpcError::new(
                "model_unavailable",
                "Select a unique model on the task device",
            ));
        }
        let model = &result["model"];
        let selection = &model["selection"];
        if model["source"] == "cloud" {
            let options = &selection["options"];
            return Ok(json!({
                "runtime":runtime,"provider":"cloud_gateway","model_id":selection["modelName"],"source":"cloud",
                "cloud_model":{"name":selection["modelName"],"type":selection["modelType"],
                    "namespace":options["weworkCloudModelNamespace"],
                    "resource_user_id":options["weworkCloudModelResourceUserId"].as_str().and_then(|id| id.parse::<u64>().ok())}
            }));
        }
        if model["source"] != "runtime" {
            return Err(AppIpcError::new(
                "model_unavailable",
                "Select a model available in the assistant runner catalog",
            ));
        }
        Ok(
            json!({"runtime":runtime,"provider":model["provider"],"model_id":selection["modelName"]}),
        )
    }

    fn assistant_creation_context(&self, user: i64, task: &str) -> ControlContext {
        ControlContext {
            request: ExecutionRequest {
                extra: serde_json::Map::from_iter([("user_id".into(), json!(user))]),
                ..Default::default()
            },
            device_id: self.device_id.clone(),
            task_id: task.to_owned(),
            use_runtime_backend: true,
            task_authority: None,
        }
    }

    pub(super) async fn submit_assistant_task(
        &self,
        identity: &StandInMcpIdentity,
        args: &Value,
        actor: &RuntimeTaskLink,
        caller_command: Option<&str>,
        id: &str,
        store: &LocalTaskStore,
    ) -> Result<Value, AppIpcError> {
        let selected = args["execution"]["deviceId"]
            .as_str()
            .unwrap_or(&self.device_id);
        let local = self.stand_in_device_runs_here(selected);
        let device: &str = if local { &self.device_id } else { selected };
        if !local && args["execution"]["projectSpace"]["store"] == "local" {
            return Err(AppIpcError::new(
                "invalid_creation_options",
                "Local project spaces require their local executor",
            ));
        }
        let sources = self.capture_delegated_read_sources(identity, args)?;
        if !local && !sources.is_empty() {
            return Err(AppIpcError::new(
                "remote_read_scope_unavailable",
                "Selected connections can only be read on the assistant device",
            ));
        }
        let (source_route, backend_url) = if local {
            store
                .materialize_implicit_primary(identity.user, &self.device_id)
                .map_err(super::super::stand_in::settings_error)?;
            (None, None)
        } else {
            let connection = self.assistant_dispatch_connection(identity.user).await?;
            self.control_assert_device_available(
                &self.assistant_creation_context(identity.user, &identity.task_id),
                device,
            )
            .await?;
            (Some(self.cloud_device_id()?), Some(connection.backend_url))
        };
        let request_id = required(args, "requestId")?;
        let metadata = delegation_metadata(actor, "@owner", "@primary")?;
        let root = required(&metadata, "root")?;
        let owner = &actor.runtime_handle["executionRequest"]
            [super::super::stand_in_proposal_continuations::OWNER];
        let mut intent = json!({
            "sourceDevice":self.device_id,"sourceTaskId":identity.task_id,"sourceRoute":source_route,
            "backendUrl":backend_url,"targetDevice":device,"ownerRequest":owner,"userId":identity.user,"roleId":"@primary","roleName":"Assistant",
            "requestId":request_id,"title":required(args,"title")?,"message":required(args,"message")?,
            "roleDelegation":metadata,"execution":args["execution"]
        });
        intent["execution"]["deviceId"] = json!(device);
        let origin = &actor.runtime_handle["origin"];
        match origin["type"].as_str() {
            Some("issue_dispatch") => {
                intent[ISSUE_GRANT] =
                    self.issue_delegation_grant(identity.user, &identity.task_id, root)?;
            }
            Some("stand_in_task") => {
                if let Some((key, parent)) =
                    self.admitted_delegation_request(store, actor, identity.user)?
                {
                    intent[key] = parent["intent"][key].clone();
                    self.revalidate_inherited_issue_grant(actor, &intent)
                        .await?;
                } else if identity.user != 0 || !self.role_grant_is_authorized(actor, &intent) {
                    return Err(denied());
                }
            }
            _ if identity.user != 0 => {
                let connection = self.require_runtime_connection()?;
                intent[OWNER_GRANT] = json!({"root":root,"rootTaskId":identity.task_id,
                    "userId":identity.user,"backend":connection.backend_url,"ownerRequest":owner});
            }
            _ => {}
        }
        if local {
            intent["readSources"] = json!(sources);
        }
        let reservation = self
            .reserve_initial_assistant_task(
                actor,
                caller_command,
                AssistantTaskReservation {
                    store,
                    task_id: id,
                    user: identity.user,
                    root,
                    intent: &intent,
                },
            )
            .await?;
        let replayed = reservation["alreadyAccepted"] == true;
        let row = if local && !replayed {
            super::super::dispatch::boxed_rpc(|| {
                self.release_dependent_role(store, id, &reservation)
            })
            .await?;
            store
                .stand_in_role_request(id, identity.user)
                .map_err(super::super::stand_in::settings_error)?
                .ok_or_else(denied)?
        } else {
            reservation
        };
        let result = self.role_submission_response(identity.user, id, &row, replayed);
        Ok(Self::assistant_task_receipt(result, id))
    }

    pub(super) fn assistant_execution_catalog_device<'a>(
        &'a self,
        args: &'a Value,
    ) -> Option<&'a str> {
        (args["kind"] != "devices").then(|| args["deviceId"].as_str().unwrap_or(&self.device_id))
    }

    pub(super) async fn list_assistant_task_execution_options(
        &self,
        identity: &StandInMcpIdentity,
        args: &Value,
        cross_device: bool,
    ) -> Result<Value, AppIpcError> {
        let kind = required(args, "kind")?;
        let context = self.assistant_creation_context(identity.user, &identity.task_id);
        if kind == "devices" {
            self.verify_runtime_user(&json!({"userId":identity.user}))
                .await?;
            let mut catalog = self.control_list_devices(&context).await?;
            if !cross_device {
                if let Some(items) = catalog["items"].as_array_mut() {
                    items.retain(|device| device["current"] == true);
                    catalog["total"] = json!(items.len());
                }
            }
            return Ok(catalog);
        }
        let payload = match kind {
            "models" => json!({}),
            "projects" => json!({"codeProjects":{"query":args["query"]}}),
            _ => {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Unknown task execution option kind",
                ));
            }
        };
        let device = self
            .assistant_execution_catalog_device(args)
            .ok_or_else(denied)?;
        if self.stand_in_device_runs_here(device) {
            return match kind {
                "projects" => self.control_list_projects(&payload["codeProjects"], true),
                _ => self.runner_catalog().await,
            };
        }
        let connection = self.assistant_dispatch_connection(identity.user).await?;
        self.control_assert_device_available(&context, device)
            .await?;
        let relay = super::super::stand_in_role_delegation::connect_role_relay(&connection).await?;
        let result = relay
            .request(device, "runtime.runner.catalog", payload)
            .await;
        relay.close().await;
        result
    }

    pub(super) async fn start_assistant_project_task(
        &self,
        mut payload: Value,
        project: &Value,
        initial_permissions: Option<InitialStandInPermissions>,
        owner_request: Option<&RuntimeTaskLink>,
    ) -> Result<Value, AppIpcError> {
        let user = payload["origin"]["userId"].as_i64().ok_or_else(denied)?;
        let id = required(&payload, "taskId")?.to_owned();
        let context = self.assistant_creation_context(user, &id);
        payload["deviceId"] = json!(self.device_id);
        let origin = payload["origin"].clone();
        if payload["executionRequest"]["standaloneChatWorkspace"] == true {
            payload["standaloneChatWorkspace"] = json!(true);
        }
        if project["store"] == "backend" {
            self.verify_runtime_user(&json!({"userId":user})).await?;
        }
        let binding = self
            .control_prepare_creation_binding(
                &context,
                &json!({"project_space":project}),
                &mut payload,
            )
            .await?;
        let result = Box::pin(self.create_bound_assistant_project_task(
            &context,
            payload,
            origin,
            initial_permissions,
            owner_request,
        ))
        .await;
        if self.local_task_link(&id).is_none()
            && !result.as_ref().is_ok_and(|value| value["accepted"] == true)
        {
            self.control_rollback_creation_binding(
                &context,
                binding.as_ref(),
                &self.device_id,
                &id,
            )
            .await?;
        }
        result
    }

    async fn create_bound_assistant_project_task(
        &self,
        context: &ControlContext,
        mut payload: Value,
        mut origin: Value,
        initial_permissions: Option<InitialStandInPermissions>,
        owner_request: Option<&RuntimeTaskLink>,
    ) -> Result<Value, AppIpcError> {
        if payload["origin"]["projectStore"] == "cloud" {
            // A saved binding alone can be written by a viewer. Materialization checks execution.
            let fields = [
                "taskId",
                "deviceId",
                "runtime",
                "message",
                "title",
                "workspacePath",
                "standaloneChatWorkspace",
                "cloudProjectId",
                "origin",
            ];
            let intent = Value::Object(
                fields
                    .into_iter()
                    .filter_map(|field| {
                        payload
                            .get(field)
                            .cloned()
                            .map(|value| (field.to_owned(), value))
                    })
                    .collect(),
            );
            self.control_materialize_local(context, intent, true)
                .await?;
        }
        origin["projectStore"] = payload["origin"]["projectStore"].clone();
        origin["cloudProjectId"] = payload["cloudProjectId"].clone();
        payload["origin"] = origin;
        Box::pin(self.create_task_with_initial_permissions(
            payload,
            super::super::tasks::TaskStartInput::Other,
            initial_permissions,
            owner_request,
        ))
        .await
    }
}
