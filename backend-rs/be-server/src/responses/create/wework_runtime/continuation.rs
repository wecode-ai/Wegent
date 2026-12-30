// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Compile follow-up turns using the persisted runtime and model binding.

use brz_http_server::StatusCode;
use serde_json::{Map, Value, json};

use super::{
    ModelSelection, bind_workspace, compile_execution, materialize, runtime_attachments, user_row,
};
use crate::RuntimeResources;
use crate::http_compat::FastApiError;

#[async_trait::async_trait]
impl wegent_runtime_work::ContinuationCompiler for RuntimeResources {
    async fn interpreted_answer(&self, owner: i64, body: &Value) -> Result<Value, FastApiError> {
        crate::dingtalk_chatbot_owner::runtime::interpreted(self, owner, body).await
    }

    async fn attachments(&self, owner: i64, ids: &[i64]) -> Result<Vec<Value>, FastApiError> {
        runtime_attachments(&self.requests.mysql, owner, ids).await
    }

    async fn compile(
        &self,
        owner: i64,
        task: &str,
        device: &str,
        message: &str,
        context: wegent_runtime_work::ContinuationContext<'_>,
        binding: Option<&Value>,
        selection: &Value,
        attachment_ids: &[i64],
    ) -> Result<Value, FastApiError> {
        let history = context.history();
        let path = &history.workspace_path;
        let team_id = binding.and_then(|h| h["wegentTeam"]["id"].as_i64());
        let selection = continuation_model(selection)?;
        if let Some(team_id) = team_id {
            let mut intent = json!({"schemaVersion":3,"wegentTeamId":team_id,"taskId":task,"deviceId":device,"workspacePath":path,"runtime":history.runtime,"newSession":false,"message":message,"attachmentIds":attachment_ids,"origin":history.origin});
            if let Some(provider) = binding
                .and_then(|h| h["providerInstanceId"].as_str())
                .filter(|s| !s.trim().is_empty())
            {
                intent["providerInstanceId"] = json!(provider);
            }
            if let Some(model) = selection {
                intent["modelId"] = json!(model.model_name);
                intent["modelType"] = json!(model.model_type);
                intent["modelOptions"] = json!(model.options);
            }
            return Box::pin(materialize::continue_team(&self.requests, owner, intent)).await;
        }
        if !context.authorized_board_task()
            && history
                .origin
                .as_ref()
                .and_then(Value::as_object)
                .is_some_and(materialize::delegated_origin)
        {
            return Err(FastApiError::forbidden(
                "Insufficient permission to execute in this project",
            ));
        }
        let title: String = message
            .trim()
            .lines()
            .next()
            .unwrap_or("Untitled runtime task")
            .chars()
            .take(80)
            .collect();
        let (acp_native, delegated_acp_cloud) = if history.runtime == "acp" {
            resolve_acp_continuation_model(binding, selection.as_ref())?
        } else {
            (None, None)
        };
        let native = selection
            .as_ref()
            .filter(|s| history.runtime == "codex" && s.model_type == "runtime");
        let account = user_row(&self.requests.mysql, owner).await?;
        let principal = native.map(|model| {
            (
                model,
                account.user_name.clone(),
                account.role.clone(),
                account.preferences.clone(),
            )
        });
        let cloud_selection = if acp_native.is_some() || native.is_some() {
            None
        } else {
            delegated_acp_cloud.as_ref().or(selection.as_ref())
        };
        let group = context.authorized_board_task()
            && history.runtime == "codex"
            && history
                .origin
                .as_ref()
                .is_some_and(wegent_protocol::ExecutionRequest::project_group_origin);
        let device_profile = group
            && history
                .origin
                .as_ref()
                .is_some_and(|origin| origin["deviceModelBinding"] == true);
        let mut request = compile_execution(
            &self.requests,
            account,
            task,
            device,
            message,
            &title,
            "",
            cloud_selection.filter(|_| !device_profile),
            attachment_ids,
            history.personal_runtime_control && !context.authorized_board_task(),
        )
        .await?;
        if let Some((model_id, provider, options)) = acp_native {
            request["model_config"] = json!({"model_id": model_id, "model_provider": provider});
            materialize::apply_runtime_options(&mut request, &options)?;
        } else if let Some((model, name, role, preferences)) = principal {
            request["model_config"] = if let Some(provider) = model
                .options
                .get("runnerModelProvider")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                json!({"model_id":model.model_name,"model_provider":provider})
            } else {
                Value::Object(
                    wegent_execution_preparation::subscription::generation_scope(
                        self.requests.mysql.clone(),
                        owner,
                        name,
                        role,
                        crate::responses::create::socket_runtime_model::runtime_config(
                            self.requests.resource_lookup(),
                            Some(owner),
                            &model.model_name,
                            Some(&Value::Object(model.options.clone())),
                        ),
                    )
                    .await?,
                )
            };
            materialize::apply_runtime_options(&mut request, &model.options)?;
            crate::responses::create::runtime_config::apply_user_runtime_config(
                &self.requests.mysql,
                &mut request["model_config"],
                owner,
                Some(&preferences),
            )
            .await?;
        }
        if group {
            request["auth_token"] = Value::Null;
            request["skill_identity_token"] = Value::Null;
        }
        bind_workspace(&mut request, path, device);
        request["origin"] = json!(history.origin);
        if context.authorized_board_task() {
            let origin = &request["origin"];
            request["cloud_project_id"] = origin
                .get("cloudProjectId")
                .unwrap_or(&origin["cloud_project_id"])
                .clone();
        }
        if selection.is_some() && history.runtime == "claude_code" {
            request["model_config"]["default_headers"]["X-Wegent-Upstream-Header-wecode-executor"] =
                json!("claude");
        }
        request["backend_url"] =
            json!(crate::config::env_or_dotenv("BACKEND_INTERNAL_URL").unwrap_or_default());
        request["additional_context"] = json!({});
        request["connector_authorization"] = json!([]);
        request["legacy_session_fallback"] = json!(false);
        Ok(request)
    }
}

type AcpContinuationResolution = (
    Option<(String, String, Map<String, Value>)>,
    Option<ModelSelection>,
);

fn resolve_acp_continuation_model(
    binding: Option<&Value>,
    selection: Option<&ModelSelection>,
) -> Result<AcpContinuationResolution, FastApiError> {
    let Some(model) = selection else {
        return Ok((None, None));
    };
    let provider = materialize::resolve_acp_provider(
        binding.and_then(|h| h["providerInstanceId"].as_str()),
        &model.options,
    )?;
    match materialize::resolve_acp_model(
        provider,
        Some(&model.model_name),
        Some(&model.model_type),
        &model.options,
    )? {
        materialize::AcpModelResolution::Native { model_id, provider } => Ok((
            Some((
                model_id.to_owned(),
                provider.to_owned(),
                model.options.clone(),
            )),
            None,
        )),
        materialize::AcpModelResolution::DelegatedCloud { model_id } => Ok((
            None,
            Some(ModelSelection {
                model_name: model_id.to_owned(),
                model_type: model.model_type.clone(),
                options: model.options.clone(),
                from_persisted: model.from_persisted,
            }),
        )),
        materialize::AcpModelResolution::None => Ok((None, None)),
    }
}

fn continuation_model(selection: &Value) -> Result<Option<ModelSelection>, FastApiError> {
    if selection.is_null() {
        return Ok(None);
    }
    let field = |key: &str| {
        selection[key]
            .as_str()
            .filter(|v| !v.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid model selection"))
    };
    let selection = ModelSelection {
        model_name: field("modelName")?,
        model_type: field("modelType")?,
        options: selection["options"]
            .as_object()
            .cloned()
            .unwrap_or_default(),
        from_persisted: false,
    };
    Ok(Some(selection))
}

#[test]
fn continuation_can_use_existing_model() {
    assert!(continuation_model(&Value::Null).unwrap().is_none());
    assert!(continuation_model(&json!({})).is_err());
    assert!(
        continuation_model(&json!({"modelName":"m","modelType":"public"}))
            .unwrap()
            .is_some()
    );
}

#[test]
fn acp_continuation_extracts_native_model_id_and_rejects_foreign_provider() {
    let selected = continuation_model(&json!({
        "modelName": "acp:[\"antigravity\",\"gemini-4-carbon\"]",
        "modelType": "runtime",
        "options": {
            "providerInstanceId": "antigravity",
            "nativeModelId": "gemini-4-carbon",
            "runnerModelProvider": "antigravity"
        }
    }))
    .unwrap();
    let (native, cloud) = resolve_acp_continuation_model(
        Some(&json!({"providerInstanceId": "antigravity"})),
        selected.as_ref(),
    )
    .unwrap();
    assert!(cloud.is_none());
    let (model_id, provider, _) = native.unwrap();
    assert_eq!(model_id, "gemini-4-carbon");
    assert_eq!(provider, "antigravity");

    let delegated = continuation_model(&json!({
        "modelName": "acp:[\"antigravity\",\"cloud-model\"]",
        "modelType": "public",
        "options": {
            "providerInstanceId": "antigravity",
            "weworkAntigravityModel": "cloud-model"
        }
    }))
    .unwrap();
    let (native, cloud) = resolve_acp_continuation_model(
        Some(&json!({"providerInstanceId": "antigravity"})),
        delegated.as_ref(),
    )
    .unwrap();
    assert!(native.is_none());
    assert_eq!(cloud.unwrap().model_name, "cloud-model");

    let mismatched = continuation_model(&json!({
        "modelName": "acp:[\"antigravity\",\"gemini-4-carbon\"]",
        "modelType": "runtime",
        "options": {
            "providerInstanceId": "antigravity",
            "nativeModelId": "gemini-4-carbon",
            "runnerModelProvider": "other"
        }
    }))
    .unwrap();
    assert!(
        resolve_acp_continuation_model(
            Some(&json!({"providerInstanceId": "antigravity"})),
            mismatched.as_ref(),
        )
        .is_err()
    );
}
