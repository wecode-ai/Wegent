// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::automations::{Automation, ConversationMode};

impl RuntimeWorkRpcHandler {
    pub(super) async fn validate_cloud_automation_target(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        self.verify_runtime_user(&payload).await?;
        if let Some(task_id) = payload["taskId"].as_str() {
            self.cloud_schedule_source(task_id, &payload)?;
        }
        if let Some(path) = payload["workspacePath"].as_str() {
            if !std::path::Path::new(path).is_dir() {
                return Err(invalid("The scheduled workspace is unavailable"));
            }
        }
        if let Some(key) = payload["runtimeProjectKey"].as_str() {
            let index = CodexGlobalProjectIndex::load();
            let project = index
                .project_for_key(key)
                .ok_or_else(|| invalid("The code project is unavailable"))?;
            if let Some(path) = payload["workspacePath"].as_str() {
                if !project
                    .roots
                    .iter()
                    .any(|root| std::path::Path::new(path).starts_with(root))
                {
                    return Err(invalid(
                        "The workspace is outside the scheduled code project",
                    ));
                }
            }
        }
        Ok(json!({"valid":true}))
    }

    pub(super) async fn execute_cloud_automation(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let run_id = required(&payload, "runId")?;
        if run_id.parse::<i64>().ok().is_none_or(|id| id <= 0) {
            return Err(invalid("Cloud occurrence identity is invalid"));
        }
        let scheduled_for = required(&payload, "scheduledFor")?
            .parse::<chrono::DateTime<chrono::Utc>>()
            .map_err(|_| invalid("Cloud occurrence time is invalid"))?;
        let mut intent = payload["intent"].clone();
        if intent["deviceId"].as_str() != Some(&self.device_id) {
            return Err(invalid("Cloud occurrence belongs to another executor"));
        }
        let command_id = required(&payload, "commandId")?;
        let task_id = required(&intent, "taskId")?.to_owned();
        let existing = json!({"userId":intent["userId"],"taskId":task_id,"commandId":command_id});
        if let Ok(receipt) = self.command_receipt(existing).await {
            return Ok(receipt);
        }
        let allowed = self
            .runtime_http(
                reqwest::Method::POST,
                &format!("/v1/wework-automation-runs/{run_id}/admission"),
                Some(&json!({
                    "admissionToken":required(&payload, "admissionToken")?,
                    "runtimeDeviceId":self.device_id
                })),
            )
            .await?;
        if allowed["accepted"] != true {
            return Err(invalid("Cloud occurrence is no longer authorized"));
        }

        if let Some(source_id) = payload["sourceTaskId"].as_str() {
            self.cloud_schedule_source(source_id, &intent)?;
            if payload["mode"] == "independent" {
                let source = self
                    .local_task_link(source_id)
                    .ok_or_else(|| invalid("Source task is unavailable"))?;
                intent["workspacePath"] = json!(source.workspace_path);
                intent["standaloneChatWorkspace"] = json!(false);
            }
        }
        intent["commandId"] = json!(command_id);
        super::automation_rpc::add_automation_context(
            &mut intent,
            required(&payload, "automationId")?,
            run_id,
            scheduled_for,
        );
        match payload["mode"].as_str() {
            Some("independent") => {
                let intent = self.compile_creation_intent(intent).await?;
                self.create_task(intent).await
            }
            Some("continue_thread") => {
                self.cloud_schedule_source(&task_id, &intent)?;
                let source = self
                    .local_task_link(&task_id)
                    .ok_or_else(|| invalid("Target task is unavailable"))?;
                intent["address"] = json!({"taskId":task_id,"deviceId":self.device_id,"workspacePath":source.workspace_path});
                intent["workspacePath"] = json!(source.workspace_path);
                self.send_message_from_owner(intent, true).await
            }
            _ => Err(invalid("Cloud occurrence mode is invalid")),
        }
    }

    fn cloud_schedule_source(&self, id: &str, intent: &Value) -> Result<(), AppIpcError> {
        let task = self
            .local_task_link(id)
            .ok_or_else(|| invalid("Scheduled conversation is unavailable"))?;
        if matches!(task.status.as_str(), "archived" | "cancelled")
            || super::control::cloud_bound(&task)
            || super::control::restricted_execution(&task)
            || intent["userId"].as_i64().is_none()
        {
            return Err(invalid("Scheduled conversation is unavailable"));
        }
        Ok(())
    }

    pub(super) async fn transfer_cloud_automations(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        self.verify_runtime_user(&payload).await?;
        let versions = payload
            .get("versions")
            .map(|versions| {
                serde_json::from_value::<std::collections::HashMap<String, u64>>(versions.clone())
                    .map_err(|_| invalid("Cloud transfer versions are invalid"))
            })
            .transpose()?;
        let schedules = self
            .automation_store
            .transfer_cloud_schedules(versions.as_ref())
            .map_err(|_| invalid("Could not transfer the validated device schedules"))?;
        let items = schedules.into_iter().map(|(item, runs)| {
            let definition = legacy_definition(&item, &self.device_id)?;
            let runs = runs.into_iter().map(|run| json!({
                "id":run.id,"scheduledFor":run.scheduled_for,"trigger":run.trigger,"status":run.status,
                "taskId":run.task_id,"createdAt":run.created_at,"updatedAt":run.updated_at,
            })).collect::<Vec<_>>();
            Ok(json!({"id":item.id,"version":item.version,"definition":definition,"nextRunAt":item.next_run_at,"lastRunAt":item.last_run_at,"runs":runs}))
        }).collect::<Result<Vec<_>, AppIpcError>>()?;
        Ok(json!({"items":items}))
    }
}

fn required<'a>(payload: &'a Value, key: &str) -> Result<&'a str, AppIpcError> {
    payload[key]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| invalid("Cloud occurrence payload is incomplete"))
}

fn invalid(message: &'static str) -> AppIpcError {
    AppIpcError::new("cloud_automation_unavailable", message)
}

pub(super) fn legacy_definition(
    automation: &Automation,
    device_id: &str,
) -> Result<Value, AppIpcError> {
    let intent = &automation.task_request;
    let continuation = automation
        .continuation_payload
        .as_ref()
        .unwrap_or(&automation.task_payload);
    let source_id = intent["sourceTaskId"].as_str();
    let mode = match automation.conversation_mode {
        ConversationMode::Independent => "independent",
        ConversationMode::ContinueThread => "continue_thread",
    };
    let model_payload = if mode == "continue_thread" {
        continuation
    } else {
        &automation.task_payload
    };
    let config = model_payload["modelSelection"].as_object();
    let name = config
        .and_then(|data| data.get("modelName"))
        .and_then(Value::as_str)
        .or_else(|| intent["modelId"].as_str())
        .or_else(|| model_payload["modelId"].as_str());
    let options = config
        .and_then(|data| data.get("options"))
        .or_else(|| intent.get("modelOptions"))
        .unwrap_or(&model_payload["modelOptions"]);
    let model = name.map(|name| json!({
        "name":name,"modelType":config.and_then(|data|data.get("modelType")).and_then(Value::as_str)
            .or_else(|| intent["modelType"].as_str()).or_else(|| model_payload["modelType"].as_str()).unwrap_or("runtime"),
        "namespace":options["weworkCloudModelNamespace"],"provider":options["runnerModelProvider"],
        "resourceUserId":options["weworkCloudModelResourceUserId"].as_i64()
            .or_else(|| options["weworkCloudModelResourceUserId"].as_str().and_then(|raw| raw.parse::<i64>().ok())),
        "reasoningEffort":options["reasoning_effort"].as_str().or_else(|| options["reasoning"].as_str()),
        "speed":options["speed"].as_str().or_else(|| options["service_tier"].as_str())
    }));
    let mut execution = json!({"mode":mode,"target":{
        "deviceId":device_id,"workspacePath":intent["workspacePath"].as_str()
            .or_else(|| automation.task_payload["workspacePath"].as_str()),
        "runtimeProjectKey":intent["runtimeProjectKey"],"sourceTaskId":source_id,"model":model,
        "projectId":intent["projectId"],
        "deviceWorkspaceId":if intent["projectId"].is_number() { &intent["deviceWorkspaceId"] } else { &Value::Null },
        "initialGoal":intent["initialGoal"].is_object(),
    }});
    if mode == "continue_thread" {
        execution["taskId"] = json!(continuation["taskId"]
            .as_str()
            .or_else(|| continuation["address"]["taskId"].as_str())
            .or(source_id)
            .ok_or_else(|| invalid("Legacy continuation has no target task"))?);
    }
    Ok(json!({
        "name":automation.name,"description":automation.description,"prompt":automation.prompt,
        "schedule":automation.schedule,"timezone":automation.timezone,"enabled":automation.enabled,
        "notificationPolicy":automation.notification_policy,"execution":execution,
    }))
}
