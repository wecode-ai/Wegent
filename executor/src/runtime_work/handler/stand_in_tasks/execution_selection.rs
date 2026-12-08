use super::*;
use crate::{
    runtime_work::{
        handler::stand_in_role_delegation::{
            delegation_metadata, denied, AssistantTaskReservation, ISSUE_GRANT, OWNER_GRANT,
        },
        reader::RuntimeReader,
    },
    workbench_control::read_budget::ReadBudget,
};

fn model_catalog(mut native: Value, cloud: Vec<Value>, query: Option<&str>) -> Value {
    let query = query.map(str::trim).unwrap_or_default().to_lowercase();
    let matches_query = |model: &Value, fields: &[&str]| {
        query.is_empty()
            || fields.iter().any(|field| {
                model[*field]
                    .as_str()
                    .is_some_and(|value| value.to_lowercase().contains(&query))
            })
    };
    if let Some(models) = native["models"].as_array_mut() {
        models.retain(|model| matches_query(model, &["model_id", "label", "provider"]));
    }
    native["cloud_models"] = Value::Array(
        cloud
            .into_iter()
            .filter(|model| matches_query(model, &["name", "displayName", "provider"]))
            .filter_map(|model| {
                let name = model["name"].as_str().filter(|name| !name.is_empty())?;
                Some(json!({
                    "source":"cloud",
                    "model_id":name,
                    "label":model["displayName"].as_str().unwrap_or(name),
                    "provider":model["provider"].as_str(),
                    "model_type":model["type"].as_str(),
                }))
            })
            .collect(),
    );
    native
}

fn execution_model_catalog(
    mut native: Value,
    cloud: Result<Vec<Value>, AppIpcError>,
    query: Option<&str>,
) -> Value {
    match cloud {
        Ok(cloud) => model_catalog(native, cloud, query),
        Err(error) => {
            native["cloud_models_error"] = json!({"code":error.code,"message":error.message});
            model_catalog(native, Vec::new(), query)
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn list_stand_in_models(
        &self,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        use super::super::stand_in_role_delegation::owned_role_task;
        use super::super::stand_in_task_permissions::issue_conversation_identity;
        use super::super::turns::{ControlAccountScope, StandInPermissionSource};

        if identity.device != self.device_id || identity.work.is_some() || command.is_none() {
            return Err(denied());
        }
        let (delegated, bound_account, issue) = self
            .store
            .read_retained_task(&identity.task_id, |actor| {
                let origin = &actor.runtime_handle["origin"];
                if identity.role.as_deref() != origin["standInId"].as_str()
                    || !stand_in_tasks::supports_model_catalog(origin)
                    || !owned_role_task(actor, identity.user, &self.device_id)
                    || matches!(actor.status.as_str(), "archived" | "cancelled")
                    || actor.runtime_handle["executionRequest"]["runtime_command_id"].as_str()
                        != command
                {
                    return None;
                }
                Some((
                    origin["type"] == "stand_in_task",
                    StandInPermissionSource::from_queued_value(
                        actor.runtime_handle.get("standInTaskPermissionsAccount"),
                    ),
                    supports_issue_role_delegation(origin)
                        .then(|| issue_conversation_identity(origin)),
                ))
            })
            .flatten()
            .ok_or_else(denied)?;
        if issue.as_ref().is_some_and(|issue| {
            self.store.issue_conversation(issue).as_deref() != Some(identity.task_id.as_str())
        }) {
            return Err(denied());
        }
        if identity.user == 0 {
            return self
                .runner_catalog()
                .await
                .map(|native| model_catalog(native, Vec::new(), None));
        }
        let connection = self.verified_grant_connection().await?.ok_or_else(denied)?;
        let scope = ControlAccountScope::from_connection(&connection).ok_or_else(denied)?;
        if scope.user != identity.user
            || (delegated && bound_account != StandInPermissionSource::ControlSavedTask(scope))
        {
            return Err(denied());
        }

        let (native, cloud) = tokio::try_join!(
            self.runner_catalog(),
            super::super::runner_cloud_models::fetch_cloud_models(&connection),
        )?;
        Ok(model_catalog(native, cloud, None))
    }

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
                self.require_runtime_connection()?;
                intent[OWNER_GRANT] = json!({"root":root,"rootTaskId":identity.task_id,
                    "userId":identity.user,"ownerRequest":owner});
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
        let query = args["query"].as_str();
        if self.stand_in_device_runs_here(device) {
            if kind == "projects" {
                return self.control_list_projects(&payload["codeProjects"], true);
            }
            if identity.user == 0 {
                return self
                    .runner_catalog()
                    .await
                    .map(|native| model_catalog(native, Vec::new(), query));
            }
            let cloud = async {
                let connection = self.verified_grant_connection().await?.ok_or_else(denied)?;
                if connection.authenticated_user_id != Some(identity.user) {
                    return Err(denied());
                }
                super::super::runner_cloud_models::fetch_cloud_models(&connection).await
            };
            let (native, cloud) = tokio::join!(self.runner_catalog(), cloud);
            return Ok(execution_model_catalog(native?, cloud, query));
        }
        if !cross_device {
            return Err(denied());
        }
        let connection = self.assistant_dispatch_connection(identity.user).await?;
        self.control_assert_device_available(&context, device)
            .await?;
        let budget = if kind == "projects" {
            ReadBudget::catalog()
        } else {
            ReadBudget::new(Duration::from_secs(20))
        };
        let relay = RuntimeReader::connect_account(&connection, budget).await?;
        let native = relay.request(device, "runtime.runner.catalog", payload);
        let result = if kind == "models" {
            let (native, cloud) = tokio::join!(
                native,
                super::super::runner_cloud_models::fetch_cloud_models(&connection),
            );
            native.map(|native| execution_model_catalog(native, cloud, query))
        } else {
            native.await
        };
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

#[cfg(test)]
#[tokio::test]
async fn stand_in_model_catalog_is_account_bound_at_each_delegation_level() {
    use axum::{http::HeaderMap, routing::get, Json, Router};

    let router = Router::new()
        .route(
            "/api/devices/runtime-owner",
            get(|| async { Json(json!({"id":7})) }),
        )
        .route(
            "/api/models/unified",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer wg-model-test");
                Json(json!({"data":[{
                    "name":"team-model","displayName":"Team Model","type":"group",
                    "provider":"example","config":{"api_key":"server-only"}
                }]}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("worker-device", "/nonexistent")
        .with_backend_connection(Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: backend.clone(),
            auth_token: "wg-model-test".into(),
            ..Default::default()
        }))));
    handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));

    for (task, parent) in [("child", "issue"), ("grandchild", "child")] {
        let mut actor = RuntimeTaskLink::new_pending_with_runtime(
            task.into(),
            "/tmp".into(),
            task.into(),
            "codex",
        );
        actor.runtime_handle = json!({
            "origin":{"type":"stand_in_task","initiatedBy":"stand_in","userId":7,
                "deviceId":"worker-device","standInId":"specialist","sourceTaskId":parent},
            "executionRequest":{"user_id":7,"runtime_command_id":"current"},
            "standInTaskPermissionsAccount":{"controlUserId":7}
        });
        let identity = StandInMcpIdentity {
            task_id: task.into(),
            user: 7,
            device: "worker-device".into(),
            role: Some("specialist".into()),
            work: None,
            ask_before_act: false,
            coordinator_batch: None,
            project: None,
            review: false,
            memory_review: false,
            readonly_worker: true,
        };
        handler.store.upsert_task(actor.clone());
        let result = handler
            .list_stand_in_models(&identity, Some("current"))
            .await
            .unwrap();
        assert_eq!(result["cloud_models"][0]["model_id"], "team-model");
        assert!(!result.to_string().contains("server-only"));
        let options = handler
            .list_assistant_task_execution_options(
                &identity,
                &json!({"kind":"models","query":" TEAM "}),
                false,
            )
            .await
            .unwrap();
        assert_eq!(options["cloud_models"], result["cloud_models"]);
        assert!(handler
            .list_stand_in_models(&identity, Some("previous"))
            .await
            .is_err());
        actor.runtime_handle["standInTaskPermissionsAccount"]["controlUserId"] = json!(8);
        handler.store.upsert_task(actor);
        assert!(handler
            .list_stand_in_models(&identity, Some("current"))
            .await
            .is_err());
    }
    server.abort();
}

#[cfg(test)]
#[test]
fn stand_in_model_query_filters_native_and_cloud_options() {
    let catalog = model_catalog(
        json!({"models":[{"model_id":"local","label":"DeepSeek Local"},{"model_id":"other"}]}),
        vec![
            json!({"name":"deepseek-flash","provider":"claude","type":"public"}),
            json!({"name":"other-cloud"}),
        ],
        Some("DeepSeek"),
    );
    assert_eq!(
        catalog["models"],
        json!([{"model_id":"local","label":"DeepSeek Local"}])
    );
    assert_eq!(
        catalog["cloud_models"],
        json!([{
            "source":"cloud","model_id":"deepseek-flash","label":"deepseek-flash",
            "provider":"claude","model_type":"public"
        }])
    );
    let unavailable = execution_model_catalog(
        json!({"models":[{"model_id":"local"}]}),
        Err(AppIpcError::new(
            "cloud_unavailable",
            "Cloud catalog unreachable",
        )),
        None,
    );
    assert_eq!(unavailable["models"][0]["model_id"], "local");
    assert_eq!(
        unavailable["cloud_models_error"]["code"],
        "cloud_unavailable"
    );
}

#[cfg(test)]
async fn serve_execution_options_socket(
    mut socket: axum::extract::ws::WebSocket,
    expected_namespace: &'static str,
    expected_token: &'static str,
) {
    use axum::extract::ws::Message;

    let _ = socket
        .send(Message::Text(
            r#"0{"sid":"options-test","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#
                .into(),
        ))
        .await;
    let connect_prefix = format!("40{expected_namespace},");
    let event_prefix = format!("42{expected_namespace},");
    while let Some(Ok(message)) = socket.next().await {
        let Message::Text(packet) = message else {
            continue;
        };
        if let Some(auth) = packet.strip_prefix(&connect_prefix) {
            let auth: Value = serde_json::from_str(auth).unwrap();
            assert_eq!(auth["token"], expected_token);
            let _ = socket
                .send(Message::Text(
                    format!("40{expected_namespace},{{\"sid\":\"options-test\"}}").into(),
                ))
                .await;
            continue;
        }
        if let Some(rest) = packet.strip_prefix("40") {
            let namespace = rest.split(',').next().unwrap_or("");
            let _ = socket
                .send(Message::Text(
                    format!("44{namespace},{{\"message\":\"Unauthorized\"}}").into(),
                ))
                .await;
            break;
        }
        if packet.starts_with("41") {
            break;
        }
        if packet == "3" {
            continue;
        }
        let packet = packet
            .strip_prefix(&event_prefix)
            .expect("expected account relay namespace");
        let (ack_id, args) = packet.split_at(packet.find('[').unwrap());
        let args: Value = serde_json::from_str(args).unwrap();
        assert_eq!(args[0], "runtime:request");
        let request = &args[1];
        assert_eq!(request["device_id"], "remote-device");
        assert_eq!(request["method"], "runtime.runner.catalog");
        let timeout_seconds = request["timeout_seconds"].as_u64().unwrap();
        let result = if request["params"].get("codeProjects").is_some() {
            assert!(timeout_seconds <= 10);
            assert_eq!(request["params"]["codeProjects"]["query"], "wegent");
            json!({"items":[{"key":"wegent","name":"Wegent","workspace_path":"/code/Wegent"}],"total":1})
        } else {
            assert!(timeout_seconds <= 20);
            assert_eq!(request["params"], json!({}));
            json!({"models":[{"model_id":"deepseek-local","label":"DeepSeek Local"},{"model_id":"other"}]})
        };
        let ack = json!({"id":request["id"],"ok":true,"result":result});
        if socket
            .send(Message::Text(
                format!("43{expected_namespace},{ack_id}[{ack}]").into(),
            ))
            .await
            .is_err()
        {
            break;
        }
    }
}

#[cfg(test)]
async fn start_execution_options_server(
    expected_namespace: &'static str,
    token: &'static str,
) -> (ConnectionConfig, tokio::task::JoinHandle<()>) {
    use axum::{extract::WebSocketUpgrade, http::HeaderMap, routing::get, Json, Router};

    let expected_auth = format!("Bearer {token}");
    let owner_auth = expected_auth.clone();
    let models_auth = expected_auth;
    let router = Router::new()
        .route(
            "/api/devices/runtime-owner",
            get(move |headers: HeaderMap| {
                let owner_auth = owner_auth.clone();
                async move {
                    assert_eq!(headers["authorization"], owner_auth);
                    Json(json!({"id":7}))
                }
            }),
        )
        .route(
            "/api/devices",
            get(|| async {
                Json(json!({"items":[{"device_id":"remote-device","device_type":"remote","status":"online"}]}))
            }),
        )
        .route(
            "/api/models/unified",
            get(move |headers: HeaderMap| {
                let models_auth = models_auth.clone();
                async move {
                    assert_eq!(headers["authorization"], models_auth);
                    Json(json!({"data":[
                        {"name":"deepseek-cloud","displayName":"DeepSeek Cloud","type":"public","provider":"deepseek"},
                        {"name":"other-cloud","displayName":"Other Cloud","type":"public","provider":"other"}
                    ]}))
                }
            }),
        )
        .route(
            "/socket.io/",
            get(move |upgrade: WebSocketUpgrade| async move {
                upgrade.on_upgrade(move |socket| {
                    serve_execution_options_socket(socket, expected_namespace, token)
                })
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let connection = ConnectionConfig {
        backend_url: format!("http://{address}"),
        socket_url: format!("ws://{address}/socket.io/"),
        auth_token: token.into(),
        authenticated_user_id: (!token.starts_with("wg-")).then_some(7),
        ..Default::default()
    };
    (connection, server)
}

#[cfg(test)]
#[tokio::test]
async fn cross_device_execution_options_use_account_relay_namespace() {
    for (token, expected_namespace) in [
        ("wg-device-options-test", "/wework-runtime-read"),
        ("jwt-desktop-options-test", "/wework-runtime"),
    ] {
        let (connection, server) = start_execution_options_server(expected_namespace, token).await;
        let handler = RuntimeWorkRpcHandler::new("cloud-device", "/nonexistent")
            .with_backend_connection(Arc::new(Mutex::new(Some(connection))));
        let identity = StandInMcpIdentity {
            task_id: "assistant-task".into(),
            user: 7,
            device: "cloud-device".into(),
            role: Some("@primary".into()),
            work: None,
            ask_before_act: false,
            coordinator_batch: None,
            project: None,
            review: false,
            memory_review: false,
            readonly_worker: false,
        };

        let projects = handler
            .list_assistant_task_execution_options(
                &identity,
                &json!({"kind":"projects","deviceId":"remote-device","query":"wegent"}),
                true,
            )
            .await
            .unwrap();
        assert_eq!(projects["items"][0]["name"], "Wegent");

        let models = handler
            .list_assistant_task_execution_options(
                &identity,
                &json!({"kind":"models","deviceId":"remote-device","query":"deepseek"}),
                true,
            )
            .await
            .unwrap();
        assert_eq!(
            models["models"],
            json!([{"model_id":"deepseek-local","label":"DeepSeek Local"}])
        );
        assert_eq!(models["cloud_models"][0]["model_id"], "deepseek-cloud");
        assert_eq!(models["cloud_models"].as_array().unwrap().len(), 1);
        server.abort();
    }
}
