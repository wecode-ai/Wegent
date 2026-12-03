use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_schedule(
        &self,
        context: &ControlContext,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        if self
            .cloud_connection_observations
            .load(std::sync::atomic::Ordering::Acquire)
            && !self.automation_store.cloud_schedules_transferred()
        {
            let device_id = self.cloud_device_id()?;
            self.runtime_http(
                reqwest::Method::POST,
                &format!("/v1/wework-automations/devices/{device_id}/migrate"),
                None,
            )
            .await?;
        }
        if self.automation_store.cloud_schedules_transferred() {
            return self.cloud_control_schedule(context, operation, args).await;
        }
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

    async fn cloud_control_schedule(
        &self,
        context: &ControlContext,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        const PATH: &str = "/v1/wework-automations";
        if operation == "list_automations" {
            let mut items = Vec::new();
            let mut cursor = 0;
            loop {
                let response = self
                    .runtime_http(
                        reqwest::Method::GET,
                        &format!("{PATH}?after={cursor}"),
                        None,
                    )
                    .await?;
                items.extend(
                    response["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(cloud_control_summary),
                );
                let Some(next) = response["nextCursor"]
                    .as_i64()
                    .filter(|next| *next > cursor)
                else {
                    return Ok(json!({"items":items}));
                };
                cursor = next;
            }
        }
        if operation == "create_automation" {
            let source = if let Some(conversation) = args.get("conversation_id") {
                self.control_target(&json!({"conversation_id":conversation}))?
            } else {
                self.store
                    .get_task(&context.task_id)
                    .ok_or_else(|| AppIpcError::new("not_found", "Source conversation not found"))?
            };
            self.authorize_control_target(context, &source).await?;
            if cloud_bound(&source) || restricted_execution(&source) {
                return Err(AppIpcError::new(
                    "project_automation_required",
                    "Personal automation requires an unrestricted personal source conversation",
                ));
            }
            let automation: crate::runtime_work::automations::Automation = serde_json::from_value(json!({
                "id":"","version":0,"name":args["name"],"prompt":args["prompt"],
                "schedule":args["schedule"],"timezone":args["timezone"],
                "enabled":args.get("enabled").unwrap_or(&Value::Bool(true)),
                "conversationMode":args.get("conversation_mode").and_then(Value::as_str).unwrap_or("independent"),
                "taskRequest":{"type":"wework_control","sourceTaskId":source.local_task_id},
            })).map_err(|_| AppIpcError::new("invalid_configuration", "Invalid schedule"))?;
            let request =
                super::super::cloud_automations::legacy_definition(&automation, &self.device_id)?;
            let response = self
                .runtime_http(reqwest::Method::POST, PATH, Some(&request))
                .await?;
            return Ok(json!({"automation":cloud_control_summary(&response["automation"])}));
        }
        let id = args["automation_id"]
            .as_str()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())
            .ok_or_else(|| {
                AppIpcError::new("bad_request", "Cloud arrangement identity is invalid")
            })?;
        let path = format!("{PATH}/{id}");
        if operation == "list_automation_runs" {
            return self
                .runtime_http(reqwest::Method::GET, &format!("{path}/runs"), None)
                .await;
        }
        if operation == "run_automation" {
            return self
                .runtime_http(
                    reqwest::Method::POST,
                    &format!("{path}/runs"),
                    Some(&json!({"requestId":uuid::Uuid::new_v4()})),
                )
                .await;
        }
        let current = self.runtime_http(reqwest::Method::GET, &path, None).await?;
        let version = current["automation"]["version"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("not_found", "Cloud arrangement not found"))?;
        let response = match operation {
            "get_automation" => current,
            "toggle_automation" => {
                self.runtime_http(
                    reqwest::Method::POST,
                    &format!("{path}/toggle"),
                    Some(&json!({"version":version,"enabled":args["enabled"]})),
                )
                .await?
            }
            "delete_automation" => {
                return self
                    .runtime_http(
                        reqwest::Method::DELETE,
                        &format!("{path}?version={version}"),
                        None,
                    )
                    .await;
            }
            "update_automation" => {
                let mut definition = current["automation"]["definition"].clone();
                for field in ["name", "prompt", "schedule", "timezone", "enabled"] {
                    if let Some(value) = args.get(field) {
                        definition[field] = value.clone();
                    }
                }
                self.runtime_http(
                    reqwest::Method::PUT,
                    &path,
                    Some(&json!({"version":args["version"],"definition":definition})),
                )
                .await?
            }
            _ => {
                return Err(AppIpcError::new(
                    "not_found",
                    "Unknown automation operation",
                ));
            }
        };
        Ok(json!({"automation":cloud_control_summary(&response["automation"])}))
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
        Ok(payload)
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

fn cloud_control_summary(row: &Value) -> Option<Value> {
    let mut summary = row["definition"].as_object()?.clone();
    let mode = summary
        .remove("execution")
        .and_then(|execution| execution.get("mode").cloned());
    if let Some(mode) = mode {
        summary.insert("conversationMode".into(), mode);
    }
    for key in [
        "id",
        "version",
        "nextRunAt",
        "lastRunAt",
        "createdAt",
        "updatedAt",
    ] {
        summary.insert(key.into(), row[key].clone());
    }
    Some(Value::Object(summary))
}
