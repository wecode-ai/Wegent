use super::*;

pub(in crate::runtime_work::handler) fn continuation_operation_id(
    device: &str,
    task: &str,
    key: &str,
) -> String {
    format!(
        "op_{:x}",
        Sha256::digest(format!("{device}\0{task}\0{key}"))
    )
}

fn control_message_payload(link: &RuntimeTaskLink, message: &str, message_id: &str) -> Value {
    let selection = link
        .runtime_handle
        .get("modelSelection")
        .or_else(|| link.runtime_handle.get("model_selection"));
    json!({"message":message,"clientUserMessageId":message_id,"modelSelection":selection})
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn control_execution_payload(
        &self,
        link: &RuntimeTaskLink,
        message: &str,
        message_id: &str,
    ) -> Result<Value, AppIpcError> {
        let mut request = runtime_event_request_from_link(link);
        if let Some(config) = self.runtime_model_config(&link.local_task_id) {
            request.model_config = config;
        }
        let mut payload = control_message_payload(link, message, message_id);
        payload["taskId"] = json!(link.local_task_id);
        payload["workspacePath"] = json!(link.workspace_path);
        payload["runtime"] = json!(link.runtime);
        request.task_id = link.local_task_id.clone();
        request.subtask_id = message_id.to_owned();
        request.prompt = json!(message);
        request.new_session = false;
        request
            .extra
            .insert("client_user_message_id".into(), json!(message_id));
        request.extra.remove("runtimeDeviceId");
        request.extra.remove("runtimeLocalTaskId");
        self.apply_backend_connection(&mut request);
        payload["executionRequest"] = serde_json::to_value(&request).map_err(|_| {
            AppIpcError::new(
                "invalid_configuration",
                "Cannot compile conversation execution",
            )
        })?;
        let selection = &payload["modelSelection"];
        let model_type = selection["modelType"]
            .as_str()
            .or_else(|| selection["model_type"].as_str())
            .unwrap_or("runtime");
        if ["public", "user", "group"].contains(&model_type) {
            let options = &selection["options"];
            let owner = options["weworkCloudModelResourceUserId"]
                .as_u64()
                .or_else(|| {
                    options["weworkCloudModelResourceUserId"]
                        .as_str()
                        .and_then(|s| s.parse().ok())
                })
                .ok_or_else(|| {
                    AppIpcError::new(
                        "model_configuration_required",
                        "Cloud model owner is missing",
                    )
                })?;
            payload["runnerRouting"] = json!({"model":{"runtime":link.runtime,"source":"cloud","cloud_model":{
                "name":selection.get("modelName").or_else(|| selection.get("model_name")),"type":model_type,
                "namespace":options["weworkCloudModelNamespace"],"resource_user_id":owner}}});
            self.materialize_runner_cloud_models(&mut payload).await?;
        } else if self.runtime_model_config(&link.local_task_id).is_none()
            && request.model_config.get("base_url").is_some()
            && request
                .model_config
                .pointer("/runtime_config/codex/use_user_config")
                != Some(&Value::Bool(true))
        {
            return Err(AppIpcError::new(
                "model_configuration_required",
                "The local model configuration must be refreshed on the owning device",
            ));
        }
        Ok(payload)
    }

    pub(super) async fn control_continue(
        &self,
        context: &ControlContext,
        link: RuntimeTaskLink,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        self.control_continue_on_device(context, &self.device_id, link, args, false)
            .await
    }

    pub(super) async fn control_continue_from_event(
        &self,
        context: &ControlContext,
        link: RuntimeTaskLink,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        self.control_continue_on_device(context, &self.device_id, link, args, true)
            .await
    }

    pub(super) async fn control_continue_on_device(
        &self,
        context: &ControlContext,
        device: &str,
        link: RuntimeTaskLink,
        args: Value,
        from_event: bool,
    ) -> Result<Value, AppIpcError> {
        let gate = self.task_send_gate(&format!("control:{device}:{}", link.local_task_id));
        let _guard = gate.lock().await;
        let message = args["message"].as_str().unwrap();
        let key = args["request_key"].as_str().unwrap();
        let queue_if_busy = args["queue_if_busy"].as_bool().unwrap_or(true);
        let operation_id = continuation_operation_id(device, &link.local_task_id, key);
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(json!({"message":message,"queue_if_busy":queue_if_busy}).to_string())
        );
        let path = self
            .store
            .index_path()
            .with_file_name("control-operations.json");
        let existing = workbench_control::journal::transact(&path, |state| {
            if let Some(existing) = state["operations"].get(&operation_id) {
                if existing["fingerprint"] != fingerprint {
                    return Err(AppIpcError::new(
                        "conflict",
                        "request_key was already used with different delivery arguments",
                    ));
                }
                return Ok(Some(existing.clone()));
            }
            Ok(None)
        })?;
        if let Some(receipt) = existing {
            return Ok(json!({"operation":receipt,"duplicate":true}));
        }
        let use_backend = device != self.device_id;
        let mut payload = if use_backend {
            // The existing Backend compiler owns project permissions and the current Team profile.
            control_message_payload(&link, message, &operation_id)
        } else {
            let mut intent = self
                .control_execution_payload(&link, message, &operation_id)
                .await?;
            let team_id = link.runtime_handle["wegentTeam"]["id"]
                .as_u64()
                .filter(|id| *id > 0);
            if !from_event && (cloud_bound(&link) || team_id.is_some()) {
                intent["origin"] = link.runtime_handle["origin"].clone();
                intent["cloudProjectId"] = link.runtime_handle["cloudProjectId"]
                    .as_str()
                    .or_else(|| link.runtime_handle["origin"]["cloudProjectId"].as_str())
                    .map(|id| json!(id))
                    .unwrap_or(Value::Null);
                if let Some(id) = team_id {
                    intent["wegentTeamId"] = json!(id);
                }
                self.control_materialize_local(context, intent, false)
                    .await?
            } else {
                intent
            }
        };
        payload["queueIfBusy"] = json!(queue_if_busy);
        if from_event {
            if let Some(presentation) = args.get("user_message_presentation") {
                payload["userMessagePresentation"] = presentation.clone();
            }
            if let Some(keys) = args.get("resource_event_keys") {
                payload["resourceEventKeys"] = keys.clone();
            }
        }
        let continuation_user = if !use_backend && !from_event {
            let connected_user = self
                .backend_connection_snapshot()?
                .and_then(|connection| connection.authenticated_user_id);
            context
                .task_authority
                .filter(|authority| !authority.delegated)
                .and_then(|authority| authority.user_id)
                .filter(|user| {
                    Some(*user) == connected_user
                        && context.request.extra["user_id"].as_i64() == Some(*user)
                        && super::super::stand_in_task_permissions::control_target_saved_permissions(
                            &link, *user, device,
                        )
                })
        } else {
            None
        };
        let mut receipt = json!({"operation_id":operation_id,"conversation_id":args["conversation_id"],
            "device_id":device,"task_id":link.local_task_id,"fingerprint":fingerprint,"delivery_status":"pending","created_at":now_ms()});
        let raced = workbench_control::journal::transact(&path, |state| {
            if let Some(existing) = state["operations"].get(&operation_id) {
                if existing["fingerprint"] != fingerprint {
                    return Err(AppIpcError::new(
                        "conflict",
                        "request_key was already used with different delivery arguments",
                    ));
                }
                return Ok(Some(existing.clone()));
            }
            state["operations"][&operation_id] = receipt.clone();
            Ok(None)
        })?;
        if let Some(existing) = raced {
            return Ok(json!({"operation":existing,"duplicate":true}));
        }
        let result = if use_backend {
            payload["address"] = json!({
                "deviceId":device,"taskId":link.local_task_id,"workspacePath":link.workspace_path,
                "runtimeHandle":{"wegentTeam":link.runtime_handle["wegentTeam"]}
            });
            self.control_backend(context, "/runtime-work/send", payload)
                .await
        } else if from_event {
            self.send_message_from_event(payload).await
        } else if let Some(user) = continuation_user {
            self.send_control_continuation(payload, user).await
        } else {
            self.send_message(payload).await
        };
        match result {
            Ok(response) => {
                let accepted = response["accepted"] == true;
                receipt["delivery_status"] = json!(if accepted { "accepted" } else { "rejected" });
                receipt["result"] = response;
            }
            Err(error) => {
                // The transport may have failed after acceptance. Preserve uncertainty and never resend blindly.
                receipt["delivery_status"] = json!("needs_attention");
                receipt["error"] = json!({"code":error.code,"message":error.message});
            }
        }
        workbench_control::journal::transact(&path, |state| {
            state["operations"][&operation_id] = receipt.clone();
            Ok(())
        })?;
        Ok(json!({"operation":receipt,"duplicate":false}))
    }

    pub(super) async fn control_get_operation(
        &self,
        context: &ControlContext,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let path = self
            .store
            .index_path()
            .with_file_name("control-operations.json");
        let receipt = workbench_control::journal::transact(&path, |state| {
            state["operations"]
                .get(args["operation_id"].as_str().unwrap())
                .cloned()
                .ok_or_else(|| AppIpcError::new("not_found", "Operation not found"))
        })?;
        let task = if receipt["device_id"]
            .as_str()
            .is_none_or(|device| device == self.device_id)
        {
            receipt["task_id"]
                .as_str()
                .and_then(|task| self.store.get_task(task))
        } else {
            None
        };
        if let Some(link) = task.as_ref() {
            self.authorize_control_target(context, link).await?;
        }
        Ok(
            json!({"operation":receipt,"current_conversation":task.map(|link| self.control_task_view(link)),"completion":"inspect_original_conversation"}),
        )
    }
}
