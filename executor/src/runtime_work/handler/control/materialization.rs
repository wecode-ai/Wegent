//! Share the desktop's existing compiler while keeping dispatch device-local.
use super::*;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn materialize_app_grant_continuation(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        self.materialize_saved_issue_continuation(payload, None)
            .await
    }

    pub(in crate::runtime_work::handler) async fn materialize_saved_issue_continuation(
        &self,
        mut payload: Value,
        pinned: Option<&ConnectionConfig>,
    ) -> Result<Value, AppIpcError> {
        if !payload["requestUserInputResponse"].is_null()
            || !payload["request_user_input_response"].is_null()
        {
            return Ok(payload);
        }
        let raw_request = payload
            .get("executionRequest")
            .or_else(|| payload.get("execution_request"));
        if !raw_request.is_some_and(Value::is_object) {
            return Ok(payload);
        }
        let Some(task) = runtime_task_id(&payload) else {
            return Ok(payload);
        };
        let Some((origin, workspace, runtime, team, title, model_selection)) = self
            .store
            .read_loaded_task_with_conversation_bindings(&task, |link, issues, _| {
                super::super::stand_in_task_permissions::task_permissions(link)?;
                let origin = self.owned_issue_origin(link)?;
                let identity =
                    super::super::stand_in_task_permissions::issue_conversation_identity(origin);
                if origin["projectStore"] == "local"
                    || origin["backendUrl"].as_str().is_none_or(str::is_empty)
                    || issues.get(&identity) != Some(&task)
                {
                    return None;
                }
                Some((
                    origin.clone(),
                    link.workspace_path.clone(),
                    link.runtime.clone(),
                    link.runtime_handle["wegentTeam"]["id"].clone(),
                    link.title.clone(),
                    link.runtime_handle
                        .get("modelSelection")
                        .or_else(|| link.runtime_handle.get("model_selection"))
                        .cloned(),
                ))
            })
            .flatten()
        else {
            return Ok(payload);
        };
        if execution_request(&payload).is_none() {
            return Ok(payload);
        }
        use super::super::turns::ControlAccountScope;
        let denied = super::super::stand_in_role_delegation::denied;
        let scope = origin["userId"]
            .as_i64()
            .and_then(ControlAccountScope::new)
            .ok_or_else(denied)?;
        let connection = match pinned {
            Some(connection) => Some(connection.clone()),
            None => self.verified_desktop_session().await?,
        }
        .filter(|connection| {
            ControlAccountScope::from_connection(connection).as_ref() == Some(&scope)
        })
        .ok_or_else(denied)?;
        let mut intent = json!({
            "taskId": task,
            "workspacePath": workspace,
            "runtime": runtime,
            "message": payload["message"].as_str().filter(|message| !message.is_empty()).unwrap_or(&title),
            "origin": origin,
            "cloudProjectId": origin["cloudProjectId"],
            "executionRequest": raw_request,
        });
        if team.is_u64() {
            intent["wegentTeamId"] = team;
        }
        for field in [
            "modelSelection",
            "modelName",
            "modelId",
            "modelType",
            "modelOptions",
            "attachmentIds",
            "attachments",
            "additionalContext",
            "clientUserMessageId",
        ] {
            if let Some(value) = payload.get(field) {
                intent[field] = value.clone();
            }
        }
        if intent["modelSelection"].is_null() {
            if let Some(model_selection) = model_selection {
                intent["modelSelection"] = model_selection;
            }
        }
        let compiled = self
            .materialize_local_execution(None, Some(&connection), intent, false)
            .await?;
        payload["executionRequest"] = compiled["executionRequest"].clone();
        Ok(payload)
    }

    pub(in crate::runtime_work::handler) async fn control_materialize_local(
        &self,
        context: &ControlContext,
        intent: Value,
        new_session: bool,
    ) -> Result<Value, AppIpcError> {
        let connection = if new_session {
            None
        } else if let Some(account) = self.control_account_connection(context).await? {
            self.verified_grant_connection().await?.filter(|verified| {
                verified.backend_url == account.backend_url
                    && verified.auth_token == account.auth_token
            })
        } else {
            None
        };
        self.materialize_local_execution(Some(context), connection.as_ref(), intent, new_session)
            .await
    }

    pub(in crate::runtime_work::handler) async fn materialize_local_execution(
        &self,
        context: Option<&ControlContext>,
        connection: Option<&ConnectionConfig>,
        mut intent: Value,
        new_session: bool,
    ) -> Result<Value, AppIpcError> {
        intent["deviceId"] = json!(self.device_id);
        if let Some(selection) = super::super::creation::normalized_selection(&intent)? {
            intent["modelId"] = selection["modelName"].clone();
            intent["modelType"] = selection["modelType"].clone();
            intent["modelOptions"] = selection["options"].clone();
            intent["modelSelection"] = selection;
        }
        let team = intent["wegentTeamId"].as_u64().is_some_and(|id| id > 0);
        let mut body = intent.clone();
        let fields = body.as_object_mut().unwrap();
        for field in [
            "executionRequest",
            "inheritModelConfiguration",
            "runtimeHandle",
        ] {
            fields.remove(field);
        }
        body["schemaVersion"] = json!(if team { 3 } else { 2 });
        body["newSession"] = json!(new_session);
        if !team {
            body["compileOnDevice"] = json!(true);
        }
        let materialized = if let Some(connection) = connection {
            let device = self.cloud_device_id().map_err(|error| {
                AppIpcError::new(
                    super::super::turns::ISSUE_DEVICE_REGISTRATION_PENDING,
                    error.message,
                )
            })?;
            body["deviceId"] = json!(device);
            Self::runtime_http_on(
                connection,
                reqwest::Method::POST,
                "/runtime-work/materialize",
                Some(&body),
            )
            .await?
        } else {
            let context = context.ok_or_else(super::super::stand_in_role_delegation::denied)?;
            self.control_backend(context, "/runtime-work/materialize", body)
                .await?
        };
        let mut compiled = materialized["payload"].clone();
        if !compiled.is_object()
            || compiled["taskId"] != intent["taskId"]
            || (!new_session && compiled["workspacePath"] != intent["workspacePath"])
        {
            return Err(AppIpcError::new(
                "invalid_response",
                "Materialization returned a different local conversation identity",
            ));
        }
        // Native credentials stay in the device's trusted profile registry.
        // Backend owns execution identity, Team configuration and resource grants.
        if !team
            && matches!(intent["modelType"].as_str(), None | Some("runtime"))
            && intent["executionRequest"]["model_config"].is_object()
        {
            compiled["executionRequest"]["model_config"] =
                intent["executionRequest"]["model_config"].clone();
        }
        if let Some(connection) = connection {
            use super::super::runtime_owner::connection_owner_key;
            if self
                .backend_connection_snapshot()?
                .as_ref()
                .map(connection_owner_key)
                != Some(connection_owner_key(connection))
            {
                return Err(super::super::stand_in_role_delegation::denied());
            }
            let task = intent["taskId"]
                .as_str()
                .ok_or_else(super::super::stand_in_role_delegation::denied)?;
            super::super::runtime_rpc::bind_compiled_continuation(&mut compiled, connection, task)?;
        }
        let mut payload = intent;
        payload
            .as_object_mut()
            .unwrap()
            .extend(compiled.as_object().unwrap().clone());
        if materialized["runtimeHandle"].is_object() {
            payload["runtimeHandle"] = materialized["runtimeHandle"].clone();
        }
        Ok(payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::handler::control::tests::{context, EnvGuard};

    #[test]
    fn materialization_preserves_model_ownership_and_rejects_identity_changes() {
        let _guard = crate::test_env::lock();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = tempfile::tempdir().unwrap();
                let _env = EnvGuard::home(root.path().to_str().unwrap());
                let app = axum::Router::new().route(
                    "/api/runtime-work/materialize",
                    axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
                        assert!(body.get("executionRequest").is_none());
                        assert!(body.get("inheritModelConfiguration").is_none());
                        let device = if body["message"] == "registered" {
                            "app-record-42"
                        } else {
                            "control-test-device"
                        };
                        assert_eq!(body["deviceId"], device);
                        assert_eq!(body["modelId"], "saved-model");
                        let team = body["message"] == "team";
                        assert_eq!(body["schemaVersion"], if team { 3 } else { 2 });
                        assert_eq!(body["compileOnDevice"], if team { Value::Null } else { json!(true) });
                        axum::Json(json!({"payload":{
                            "taskId":if body["message"] == "foreign-task" {"other-task"} else {"target"},
                            "workspacePath":if body["message"] == "foreign-workspace" {"/other"} else {"/repo"},
                            "executionRequest":{"user_id":7,"model_config":{"model_id":"current-backend-model"},
                                "origin":{"type":"board_task","dispatch_role":"executor"}}
                        }}))
                    }),
                );
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut ctx = context("caller");
                ctx.request.backend_url = Some(format!("http://{}/api", listener.local_addr().unwrap()));
                ctx.request.auth_token = Some("synthetic-token".into());
                let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
                for mode in ["native", "team", "cloud-model", "foreign-task", "foreign-workspace"] {
                    let mut intent = json!({"taskId":"target","workspacePath":"/repo","message":mode,
                        "modelSelection":{"modelName":"saved-model","modelType":if mode == "cloud-model" {"public"} else {"runtime"}},
                        "executionRequest":{"model_config":{"model_id":"device-owned-model"}},
                        "inheritModelConfiguration":true});
                    if mode == "team" {
                        intent["wegentTeamId"] = json!(7);
                    }
                    let result = handler.control_materialize_local(&ctx, intent, false).await;
                    if mode.starts_with("foreign-") {
                        assert_eq!(result.unwrap_err().code, "invalid_response");
                    } else {
                        let compiled = result.unwrap();
                        assert_eq!(compiled["executionRequest"]["model_config"]["model_id"],
                            if mode == "native" {"device-owned-model"} else {"current-backend-model"});
                        assert_eq!(compiled["executionRequest"]["origin"]["dispatch_role"], "executor");
                    }
                }
                let connection = ConnectionConfig {
                    backend_url: ctx.request.backend_url.clone().unwrap(),
                    auth_token: "synthetic-token".into(),
                    authenticated_user_id: Some(7),
                    ..Default::default()
                };
                let route = Arc::new(Mutex::new(None));
                let handler = handler.with_backend_device_route(route.clone());
                *handler.backend_connection.lock().unwrap() = Some(connection.clone());
                let materialize = || {
                    handler.materialize_local_execution(
                        None,
                        Some(&connection),
                        json!({
                            "taskId": "target",
                            "workspacePath": "/repo",
                            "message": "registered",
                            "modelSelection": {"modelName": "saved-model", "modelType": "public"},
                        }),
                        false,
                    )
                };
                assert_eq!(
                    materialize().await.unwrap_err().code,
                    super::super::super::turns::ISSUE_DEVICE_REGISTRATION_PENDING
                );
                *route.lock().unwrap() = Some("app-record-42".into());
                let compiled = materialize().await.unwrap();
                assert_eq!(compiled["deviceId"], "control-test-device");
                assert_eq!(compiled["executionRequest"]["user_id"], 7);
                server.abort();
            });
    }
}
