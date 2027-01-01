// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The saved grant identifies a task. A personal follow-up never supplies the
//! group's callback, user session, provider endpoint or inference credential.
use super::*;
use crate::{
    runtime_work::reader::{DeviceRoleConnection, RuntimeReader},
    server::local_model_proxy::GatewayCredentials,
    workbench_control::read_budget::ReadBudget,
};
use wegent_protocol::collaboration::DEVICE_MODEL_BINDING_PREFIX;

const SELECTION: &str = "group_followup_selection";
const UNAVAILABLE: &str = "Collaboration model authorization unavailable";

pub(super) fn scoped(link: &RuntimeTaskLink) -> bool {
    link.runtime == "codex"
        && (link.runtime_handle["origin"]["deviceModelBinding"] == true
            || link
                .gateway_binding
                .as_ref()
                .is_some_and(|b| b.execution_bound()))
}

pub(super) fn prepare_followup(
    link: &RuntimeTaskLink,
    payload: &Value,
    request: &mut ExecutionRequest,
) {
    request.extra.remove(SELECTION);
    if !request.project_group_execution() || link.runtime != "codex" {
        return;
    }
    if request.model_config["api_key"]
        .as_str()
        .is_some_and(|s| s.starts_with(DEVICE_MODEL_BINDING_PREFIX))
    {
        return;
    }
    if scoped(link) {
        prepare_personal(link, payload, request);
    }
}

pub(super) fn prepare_personal(
    link: &RuntimeTaskLink,
    payload: &Value,
    request: &mut ExecutionRequest,
) {
    let selection = payload
        .get("modelSelection")
        .filter(|s| s.is_object())
        .or_else(|| link.runtime_handle.get("modelSelection"))
        .unwrap_or(&link.runtime_handle["model_selection"]);
    request.auth_token = None;
    if request.extra.get(super::REMOTE_PERSONAL_RUNTIME_IDENTITY) != Some(&Value::Bool(true)) {
        request.runtime_auth_token = None;
    }
    request.skill_identity_token = None;
    request.model_config = json!({});
    request.extra.insert(SELECTION.into(), selection.clone());
}

// The lifetime signal is independent of task callbacks and inference credentials.
// Dropping the guard also releases a cancelled or partially initialized turn.
pub(super) struct ModelTurn {
    _active: tokio::sync::oneshot::Sender<()>,
}

// Look up the current device relay on each signal. Reconnecting or rotating a
// device key can replace the relay without changing the account or backend.
struct TurnChannel {
    backend: String,
    owner: i64,
    device: String,
    connection: crate::agents::model_gateway::ConnectionSnapshot,
    relay: Arc<Mutex<Option<DeviceRoleConnection>>>,
}

impl TurnChannel {
    fn current(&self) -> Option<DeviceRoleConnection> {
        let matches = self
            .connection
            .lock()
            .ok()?
            .as_ref()
            .is_some_and(|current| {
                current.backend_url == self.backend
                    && current.authenticated_user_id == Some(self.owner)
                    && current.auth_token.starts_with("wg-")
            });
        if !matches {
            return None;
        }
        self.relay
            .lock()
            .ok()?
            .clone()
            .filter(|c| c.backend == self.backend)
    }
}

impl ModelTurn {
    fn start(channel: TurnChannel, scope: String) -> Self {
        let (active, mut end) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            loop {
                let action = tokio::select! {
                    biased;
                    _ = &mut end => "close",
                    _ = tokio::time::sleep(Duration::from_secs(180)) => "keep_alive",
                };
                if let Some(connection) = channel.current() {
                    let reader = RuntimeReader::on_device(
                        connection,
                        ReadBudget::new(Duration::from_secs(5)),
                    );
                    if reader
                        .model_turn(&channel.device, json!({"action":action,"scope":scope}))
                        .await
                        .is_err()
                    {
                        log_executor_event(
                            "collaboration model turn signal failed",
                            &[("action", action.to_owned())],
                        );
                    }
                }
                if action == "close" {
                    break;
                }
            }
        });
        Self { _active: active }
    }
}

impl RuntimeWorkRpcHandler {
    /// Model-only actions never inherit an automatic turn, even when the
    /// current in-memory profile still contains the dispatch credential.
    pub(super) async fn action_credentials(
        &self,
        link: &RuntimeTaskLink,
        payload: &Value,
        request: &mut ExecutionRequest,
        persist: bool,
    ) -> Result<Option<GatewayCredentials>, String> {
        if super::super::util::stored_group_execution(&link.runtime_handle) && scoped(link) {
            request.retain_project_group_scope();
            prepare_personal(link, payload, request);
            return self
                .personal_model_credentials(&link.local_task_id, request)
                .await;
        }
        if persist {
            return self
                .model_gateway_credentials(
                    &link.local_task_id,
                    request,
                    payload.get("modelConfig").is_none(),
                )
                .await;
        }
        crate::agents::model_gateway::credentials(
            &self.backend_connection,
            request,
            link.gateway_binding.as_ref(),
            false,
            Some(self.gateway_verification()),
        )
        .await
        .map(|value| value.map(|(credentials, _)| credentials))
    }

    /// A successful native provider has no gateway credential. Cancellation
    /// belongs to the caller and must never be confused with this case.
    pub(super) async fn personal_model_credentials(
        &self,
        task: &str,
        request: &mut ExecutionRequest,
    ) -> Result<Option<GatewayCredentials>, String> {
        let selection = request.extra.remove(SELECTION).ok_or(UNAVAILABLE)?;
        if !request.project_group_execution() {
            return Err(UNAVAILABLE.into());
        }
        let saved = self
            .store
            .read_task(task, |link| link.gateway_binding.clone())
            .flatten()
            .filter(|binding| binding.execution_bound())
            .ok_or(UNAVAILABLE)?;
        if selection["modelType"] == "runtime" {
            let (result, _) = self
                .authorize_model_action(task, &saved, "personal")
                .await?;
            if result["success"] != true {
                return Err(UNAVAILABLE.into());
            }
            // Resolve a reference in the device's catalog, never a provider
            // address or API key submitted with the follow-up.
            let name = selection["modelName"].as_str().ok_or(UNAVAILABLE)?;
            let provider = &selection["options"]["runnerModelProvider"];
            request.model_config = if name.starts_with("local-model:") && provider.is_string() {
                // resolve_local_model_reference checks this exact pair in the local index.
                super::creation::codex_runtime_model_config(name, provider, &Value::Null)
            } else {
                self.creation_model_config("codex", &selection, &Value::Null)
                    .await
                    .map_err(|error| error.message)?
            };
            if request.model_config["wework_model_kind"] == "cloud" {
                return Err(UNAVAILABLE.into());
            }
            self.resolve_local_model_reference(request, task)
                .map_err(|e| e.message)?;
            super::creation::apply_creation_options(
                request,
                &json!({
                    "runtime":"codex","modelOptions":selection["options"],"modelSelection":selection
                }),
            )
            .map_err(|error| error.message)?;
            return Ok(None);
        }
        request.model_config =
            super::runner_cloud_models::personal_codex_profile(&saved, &selection)
                .ok_or(UNAVAILABLE)?;
        saved
            .personal_credentials(
                &self.backend_connection,
                &request.model_config,
                task,
                Some(self.gateway_verification()),
            )
            .await
            .map(Some)
    }

    pub(super) async fn codex_turn_credentials(
        &self,
        task: &str,
        request: &mut ExecutionRequest,
        restore: bool,
    ) -> Result<(Option<GatewayCredentials>, Option<ModelTurn>), String> {
        if request.extra.contains_key(SELECTION) {
            return self
                .personal_model_credentials(task, request)
                .await
                .map(|c| (c, None));
        }
        let credentials = self
            .model_gateway_credentials(task, request, restore)
            .await?;
        if request.model_config["manager_model_turn"] != true || !request.project_group_execution()
        {
            return Ok((credentials, None));
        }
        let saved = self
            .store
            .read_task(task, |link| link.gateway_binding.clone())
            .flatten()
            .ok_or(UNAVAILABLE)?;
        let credentials = credentials.ok_or(UNAVAILABLE)?;
        // A cancelled caller must stop immediately. If the server already opened
        // the turn, consume its bounded RPC response and drop the guard to close
        // that nonce even when nobody is waiting for the result anymore.
        let handler = self.clone();
        let task = task.to_owned();
        tokio::spawn(async move {
            let (result, channel) = handler
                .authorize_model_action(&task, &saved, "manager")
                .await?;
            let scope = result["scope"]
                .as_str()
                .filter(|s| s.starts_with(DEVICE_MODEL_BINDING_PREFIX))
                .ok_or(UNAVAILABLE)?
                .to_owned();
            let guard = ModelTurn::start(channel, scope.clone());
            Ok((Some(credentials.bind_execution(&scope)), Some(guard)))
        })
        .await
        .map_err(|_| UNAVAILABLE)?
    }

    async fn authorize_model_action(
        &self,
        task: &str,
        saved: &crate::agents::model_gateway::GatewayBinding,
        action: &str,
    ) -> Result<(Value, TurnChannel), String> {
        let (backend, owner) = self
            .backend_connection
            .lock()
            .map_err(|_| UNAVAILABLE)?
            .as_ref()
            .and_then(|c| Some((c.backend_url.clone(), c.authenticated_user_id?)))
            .ok_or(UNAVAILABLE)?;
        let scope = saved.scope_for(&backend).ok_or(UNAVAILABLE)?;
        let channel = TurnChannel {
            backend,
            owner,
            device: self.device_id.clone(),
            connection: self.backend_connection.clone(),
            relay: self.device_role_relay.clone(),
        };
        let reader = RuntimeReader::on_device(
            channel.current().ok_or(UNAVAILABLE)?,
            ReadBudget::new(Duration::from_secs(30)),
        );
        let result = reader
            .model_turn(
                &self.device_id,
                json!({"action":action,"task":task,"scope":scope}),
            )
            .await
            .map_err(|e| format!("{UNAVAILABLE} ({})", e.code))?;
        Ok((result, channel))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn personal_followup_never_forwards_login_or_client_endpoint_to_a_group() {
        let mut link = RuntimeTaskLink {
            runtime: "codex".into(),
            runtime_handle: json!({"modelSelection":{"modelName":"assigned","modelType":"public"}}),
            ..Default::default()
        };
        let mut request = ExecutionRequest {
            auth_token: Some("personal".into()),
            runtime_auth_token: Some("session".into()),
            skill_identity_token: Some("skills".into()),
            model_config: json!({"base_url":"https://untrusted.invalid","api_key":"personal"}),
            ..Default::default()
        };
        request.retain_project_group_scope();
        let mut binding = json!({"backend_url":"https://test.invalid","request_url":"https://test.invalid/request",
            "user_id":7,"launch_digest":vec![0;32],"routing_headers":[]});
        link.gateway_binding = Some(serde_json::from_value(binding.clone()).unwrap());
        prepare_followup(&link, &Value::Null, &mut request);
        assert!(!request.extra.contains_key(SELECTION));
        binding["execution"] = json!("wec1.task");
        link.gateway_binding = Some(serde_json::from_value(binding).unwrap());
        prepare_followup(&link, &Value::Null, &mut request);
        assert!(
            request.auth_token.is_none()
                && request.runtime_auth_token.is_none()
                && request.skill_identity_token.is_none()
        );
        assert_eq!(request.model_config, json!({}));
        assert_eq!(request.extra[SELECTION]["modelName"], "assigned");
        request
            .extra
            .insert(REMOTE_PERSONAL_RUNTIME_IDENTITY.into(), json!(true));
        request.runtime_auth_token = Some("remote-runtime".into());
        prepare_followup(&link, &Value::Null, &mut request);
        assert_eq!(
            request.runtime_auth_token.as_deref(),
            Some("remote-runtime")
        );
        assert!(request.auth_token.is_none() && request.skill_identity_token.is_none());
        let trusted = link.gateway_binding.as_ref().unwrap();
        let mut selection = request.extra[SELECTION].clone();
        selection["options"] = json!({
            "weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"0",
            "weworkCloudModelUpstreamApiFormat":"openai-chat-completions",
            "request_url":"https://untrusted.invalid", "api_key":"personal"
        });
        let profile =
            super::super::runner_cloud_models::personal_codex_profile(trusted, &selection).unwrap();
        assert_eq!(
            profile["base_url"],
            "https://test.invalid/api/runtime-work/llm-responses-proxy"
        );
        assert!(profile["api_key"].is_null() && profile["request_url"].is_null());
        selection["options"]["weworkCloudModelInterfaces"] =
            json!("anthropic-messages,openai-responses");
        selection["options"]["weworkCloudModelCodexRequestMode"] = json!("passthrough");
        selection["options"]["weworkCloudModelCodexCatalogModelId"] = json!("test-model");
        let selected =
            super::super::runner_cloud_models::personal_codex_profile(trusted, &selection).unwrap();
        assert_eq!(selected["upstream_api_format"], "openai-responses");
        assert_eq!(
            selected["default_headers"]["X-Wegent-Model-Interface"],
            "openai-responses"
        );
        assert_eq!(selected["codex_request_mode"], "passthrough");
        assert_eq!(selected["codex_catalog_model_id"], "test-model");
        selection["options"]["runnerModelProvider"] = json!("other");
        assert!(
            super::super::runner_cloud_models::personal_codex_profile(trusted, &selection)
                .is_none()
        );
        assert!(request.project_group_execution());
    }
}
