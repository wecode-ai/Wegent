use super::*;
use sha2::{Digest, Sha256};

mod space_binding;

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_create(
        &self,
        context: &ControlContext,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        let mut intent = self.control_creation_intent(context, &args).await?;
        if let Some(selection) = super::super::creation::normalized_selection(&intent)? {
            intent["modelId"] = selection["modelName"].clone();
            intent["modelType"] = selection["modelType"].clone();
            intent["modelOptions"] = selection["options"].clone();
            intent["modelSelection"] = selection;
        }
        let device = intent["deviceId"].as_str().unwrap().to_owned();
        let task = intent["taskId"].as_str().unwrap().to_owned();
        let backend_owned = device != self.device_id;
        let request_key = args["request_key"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let fingerprint = creation_fingerprint(&device, &args);
        if let Some(key) = request_key.as_deref() {
            if let Some(existing) =
                self.creation_journal_begin(&device, &task, key, &fingerprint)?
            {
                return Ok(existing);
            }
        }
        let binding_result = if backend_owned {
            self.control_apply_backend_project_space(&args, &mut intent)
        } else {
            self.control_prepare_creation_binding(context, &args, &mut intent)
                .await
        };
        let binding = match binding_result {
            Ok(binding) => binding,
            Err(error) => {
                if let Some(key) = request_key.as_deref() {
                    self.creation_journal_remove(&device, key)?;
                }
                return Err(error);
            }
        };
        let result = if backend_owned {
            intent.as_object_mut().unwrap().remove("executionRequest");
            intent
                .as_object_mut()
                .unwrap()
                .remove("inheritModelConfiguration");
            intent["compileOnDevice"] = json!(true);
            self.control_backend(context, "/runtime-work/create", intent)
                .await
        } else {
            async {
                let requires_materialization = intent.get("projectId").is_some()
                    || intent["attachmentIds"]
                        .as_array()
                        .is_some_and(|ids| !ids.is_empty())
                    || (intent["origin"]["projectStore"] != "local"
                        && intent["cloudProjectId"].is_string());
                if requires_materialization {
                    intent = self
                        .control_materialize_local(context, intent, true)
                        .await?;
                }
                let intent = self.compile_creation_intent(intent).await?;
                let account = self
                    .trusted_control_account_scope(context)
                    .await
                    .ok()
                    .flatten();
                self.create_personal_control_task(intent, account).await
            }
            .await
        };
        let mut result = match result {
            Ok(result) => result,
            Err(error) => {
                // A transport failure can follow acceptance. Keep the binding inspectable.
                let rejected = (!backend_owned && self.store.read_task(&task, |_| ()).is_none())
                    || error.code == "backend_request_rejected";
                if rejected {
                    if let Some(key) = request_key.as_deref() {
                        self.creation_journal_remove(&device, key)?;
                    }
                    if !backend_owned {
                        self.control_rollback_creation_binding(
                            context,
                            binding.as_ref(),
                            &device,
                            &task,
                        )
                        .await?;
                    }
                }
                if !rejected {
                    if let Some(key) = request_key.as_deref() {
                        self.creation_journal_status(&device, key, "unknown", None)?;
                    }
                    return Err(AppIpcError::new(error.code, format!(
                        "{}; creation acceptance is unknown for conversation {} (device {}, task {}). Check its state before retrying.",
                        error.message, workbench_control::conversation_id(&device, &task), device, task
                    )));
                }
                return Err(error);
            }
        };
        if result["accepted"] == false || result["success"] == false {
            if let Some(key) = request_key.as_deref() {
                self.creation_journal_remove(&device, key)?;
            }
            if !backend_owned {
                self.control_rollback_creation_binding(context, binding.as_ref(), &device, &task)
                    .await?;
            }
        }
        let Some(fields) = result.as_object_mut() else {
            if let Some(key) = request_key.as_deref() {
                self.creation_journal_remove(&device, key)?;
            }
            if !backend_owned {
                self.control_rollback_creation_binding(context, binding.as_ref(), &device, &task)
                    .await?;
            }
            return Err(AppIpcError::new(
                "invalid_response",
                "Invalid creation response",
            ));
        };
        fields.remove("runtimeHandle");
        if result["accepted"] == true && (result["taskId"] != task || result["deviceId"] != device)
        {
            if let Some(key) = request_key.as_deref() {
                self.creation_journal_remove(&device, key)?;
            }
            if !backend_owned {
                self.control_rollback_creation_binding(context, binding.as_ref(), &device, &task)
                    .await?;
            }
            return Err(AppIpcError::new(
                "invalid_response",
                "Runtime created a different conversation from the requested binding",
            ));
        }
        result["conversation_id"] = json!(workbench_control::conversation_id(&device, &task));
        result["device_id"] = json!(device);
        if let Some(binding) = binding {
            result["project_space"] = binding
        }
        if result["accepted"] == true && result["success"] != false {
            emit_runtime_work_changed(&self.event_tx, &device, &task);
        }
        if let Some(key) = request_key.as_deref() {
            self.creation_journal_status(&device, key, "accepted", Some(result.clone()))?;
        }
        Ok(result)
    }

    async fn control_creation_intent(
        &self,
        context: &ControlContext,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let source = self
            .store
            .read_task(&context.task_id, RuntimeTaskLink::shell_execution_snapshot)
            .ok_or_else(|| {
                AppIpcError::new("not_found", "Calling conversation no longer exists")
            })?;
        let mut intent = args.get("options").cloned().unwrap_or(json!({}));
        let explicit_model =
            intent.get("modelSelection").is_some() || intent.get("modelId").is_some();
        let device = string_field(&intent, "deviceId").unwrap_or_else(|| self.device_id.clone());
        let runtime = string_field(&intent, "runtime").unwrap_or_else(|| source.runtime.clone());
        if args.get("project_space").is_none() {
            self.control_assert_device_available(context, &device)
                .await?;
        }
        let provider = if runtime == "acp" {
            super::super::creation::creation_acp_provider(&intent)?
        } else {
            None
        };
        let source_provider = source.runtime_handle["providerInstanceId"].as_str();
        let inherit_model = !explicit_model
            && device == self.device_id
            && runtime == source.runtime
            && provider.is_none_or(|provider| source_provider == Some(provider));
        let default_selection = if !inherit_model && !explicit_model {
            Some(
                self.control_default_model_selection(context, &device, &runtime, provider)
                    .await?,
            )
        } else {
            None
        };
        let task = match args
            .get("request_key")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            Some(key) => deterministic_task_id(&device, key),
            None => format!("runtime-{}", uuid::Uuid::new_v4()),
        };
        intent["schemaVersion"] = json!(2);
        intent["deviceId"] = json!(device);
        intent["runtime"] = json!(runtime);
        intent["taskId"] = json!(task);
        intent["message"] = args["message"].clone();
        intent["title"] = args.get("title").cloned().unwrap_or_else(|| {
            json!(args["message"]
                .as_str()
                .unwrap()
                .lines()
                .next()
                .unwrap()
                .chars()
                .take(80)
                .collect::<String>())
        });
        let mut request = if inherit_model {
            if let Some(provider) = source_provider.filter(|_| runtime == "acp") {
                intent["providerInstanceId"] = json!(provider);
            }
            let inherited = self
                .control_execution_payload(
                    &source,
                    args["message"].as_str().unwrap(),
                    &uuid::Uuid::new_v4().to_string(),
                )
                .await?;
            if let Some(selection) = inherited
                .get("modelSelection")
                .filter(|selection| selection.is_object())
            {
                intent["modelSelection"] = selection.clone();
            }
            intent["inheritModelConfiguration"] = json!(true);
            execution_request(&inherited).unwrap()
        } else {
            creation_identity(&context.request)
        };
        if let Some(selection) = default_selection {
            intent["modelSelection"] = selection;
        }
        for key in [
            "origin",
            "cloudProjectId",
            "cloud_project_id",
            "automation_info",
            "projectId",
            "runtimeDeviceId",
            "runtimeLocalTaskId",
            "deferred_project_environment",
            "workspace",
            "standalone_chat_workspace",
            "standaloneChatWorkspace",
            "attachments",
            "additionalContext",
            "additional_context",
            "additional_skills",
            "preload_skills",
            "user_selected_skills",
            "creation_branch",
        ] {
            request.extra.remove(key);
        }
        for key in super::super::multi_worktree::DEFERRED_WORKTREE_EXTRA_KEYS {
            request.extra.remove(*key);
        }
        let shell = match runtime.as_str() {
            "acp" => "Acp",
            "claude_code" => "ClaudeCode",
            _ => "Codex",
        };
        request.bot = json!([{"id":0,"shell_type":shell}]);
        // Remote creation compiles the intent on the target device and cannot
        // recover the shell type from executionRequest.
        intent["bot"] = request.bot.clone();
        if let Some(path) = args
            .get("workspace_path")
            .or_else(|| intent.pointer("/execution/workspace/path"))
        {
            intent["workspacePath"] = path.clone();
        } else if intent.get("runtimeProjectKey").is_none()
            && intent.get("projectId").is_none()
            && intent["standaloneChatWorkspace"] != true
            && device == self.device_id
        {
            intent["workspacePath"] = json!(source.workspace_path);
        } else if device != self.device_id
            && intent.get("runtimeProjectKey").is_none()
            && intent.get("projectId").is_none()
        {
            intent["standaloneChatWorkspace"] = json!(true);
        }
        if let Some(reference) = args["reference_conversation_id"].as_str() {
            let source = self.control_target(&json!({"conversation_id":reference}))?;
            self.authorize_control_target(context, &source).await?;
            if restricted_execution(&source) {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "Delegated conversations cannot be forked into personal executions",
                ));
            }
            if source.runtime != "codex" || runtime != "codex" || device != self.device_id {
                return Err(AppIpcError::new(
                    "unsupported_reference",
                    "Native side conversations require Codex on the source device",
                ));
            }
            intent["sideSource"] = json!({"deviceId":device,"taskId":source.local_task_id,
                "workspacePath":source.workspace_path,"threadId":source.thread_id,
                "threadPath":runtime_thread_path_from_link(&source)});
            if args.get("workspace_path").is_none() {
                intent["workspacePath"] = json!(source.workspace_path)
            }
        }
        request.runtime_project_key = None;
        request.runtime_project_name = None;
        request.runtime_workspace_roots.clear();
        intent["executionRequest"] = serde_json::to_value(request).map_err(|_| {
            AppIpcError::new("invalid_configuration", "Cannot prepare execution identity")
        })?;
        Ok(intent)
    }

    fn creation_journal_path(&self) -> PathBuf {
        self.store
            .index_path()
            .with_file_name("control-creations.json")
    }

    fn creation_journal_begin(
        &self,
        device: &str,
        task: &str,
        key: &str,
        fingerprint: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        let path = self.creation_journal_path();
        let operation = creation_operation_id(device, key);
        let existing = workbench_control::journal::transact(&path, |state| {
            ensure_creations(state);
            let creations = state["creations"].as_object_mut().unwrap();
            if let Some(existing) = creations.get(&operation) {
                if existing["fingerprint"] != fingerprint {
                    return Err(AppIpcError::new(
                        "conflict",
                        "request_key was already used with different creation arguments",
                    ));
                }
                return Ok(Some(existing.clone()));
            }
            creations.insert(
                operation.clone(),
                json!({
                    "status":"preparing",
                    "device":device,
                    "task":task,
                    "fingerprint":fingerprint,
                    "created_at":now_ms()
                }),
            );
            prune_creations(creations);
            Ok(None)
        })?;
        let Some(existing) = existing else {
            return Ok(None);
        };
        if existing["result"].is_object() {
            let mut result = existing["result"].clone();
            result["duplicate"] = json!(true);
            return Ok(Some(result));
        }
        Ok(Some(json!({
            "accepted":false,
            "duplicate":true,
            "status":existing["status"],
            "message":"Creation acceptance is unknown. Inspect conversation_id; retry only with a new request_key if the conversation does not exist.",
            "conversation_id":workbench_control::conversation_id(device, task),
            "device_id":device,
            "taskId":task
        })))
    }

    fn creation_journal_status(
        &self,
        device: &str,
        key: &str,
        status: &str,
        result: Option<Value>,
    ) -> Result<(), AppIpcError> {
        let path = self.creation_journal_path();
        let operation = creation_operation_id(device, key);
        workbench_control::journal::transact(&path, |state| {
            ensure_creations(state);
            let creations = state["creations"].as_object_mut().unwrap();
            if let Some(row) = creations.get_mut(&operation) {
                row["status"] = json!(status);
                if let Some(result) = result {
                    row["result"] = result;
                }
            }
            prune_creations(creations);
            Ok(())
        })
    }

    fn creation_journal_remove(&self, device: &str, key: &str) -> Result<(), AppIpcError> {
        let path = self.creation_journal_path();
        let operation = creation_operation_id(device, key);
        workbench_control::journal::transact(&path, |state| {
            ensure_creations(state);
            let creations = state["creations"].as_object_mut().unwrap();
            creations.remove(&operation);
            prune_creations(creations);
            Ok(())
        })
    }
}

fn deterministic_task_id(device: &str, key: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(format!("{device}\0{key}")));
    format!("runtime-{}", &digest[..32])
}

fn creation_operation_id(device: &str, key: &str) -> String {
    format!("{:x}", Sha256::digest(format!("create\0{device}\0{key}")))
}

fn creation_fingerprint(device: &str, args: &Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(
            json!({
                "device":device,
                "message":args["message"],
                "title":args["title"],
                "workspace_path":args["workspace_path"],
                "project_space":args["project_space"],
                "options":args.get("options"),
                "reference_conversation_id":args["reference_conversation_id"]
            })
            .to_string()
        )
    )
}

fn ensure_creations(state: &mut Value) {
    if !state.get("creations").is_some_and(Value::is_object) {
        state["creations"] = json!({});
    }
}

fn prune_creations(creations: &mut serde_json::Map<String, Value>) {
    const RETAINED: usize = 100;
    if creations.len() <= RETAINED {
        return;
    }
    let mut ordered = creations
        .iter()
        .map(|(key, row)| (row["created_at"].as_i64().unwrap_or_default(), key.clone()))
        .collect::<Vec<_>>();
    ordered.sort_by_key(|(created_at, _)| *created_at);
    for (_, key) in ordered
        .into_iter()
        .take(creations.len().saturating_sub(RETAINED))
    {
        creations.remove(&key);
    }
}

fn creation_identity(source: &ExecutionRequest) -> ExecutionRequest {
    ExecutionRequest {
        user_name: source.user_name.clone(),
        backend_url: source.backend_url.clone(),
        auth_token: source.auth_token.clone(),
        runtime_auth_token: source.runtime_auth_token.clone(),
        skill_identity_token: source.skill_identity_token.clone(),
        model_config: json!({}),
        extra: source
            .extra
            .iter()
            .filter(|(key, _)| {
                matches!(
                    key.as_str(),
                    "user" | "user_id" | "team_id" | "team_name" | "team_namespace"
                )
            })
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creation_journal_is_idempotent_and_rejects_argument_drift() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        assert!(handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .is_none());
        let preparing = handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .unwrap();
        assert_eq!(preparing["status"], "preparing");
        assert_eq!(preparing["accepted"], false);
        assert!(handler
            .creation_journal_begin("device", "task", "request", "different")
            .is_err());
        handler
            .creation_journal_status(
                "device",
                "request",
                "accepted",
                Some(json!({"accepted":true,"taskId":"task","deviceId":"device"})),
            )
            .unwrap();
        let duplicate = handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .unwrap();
        assert_eq!(duplicate["accepted"], true);
        assert_eq!(duplicate["duplicate"], true);
    }
}

#[cfg(test)]
mod acp_tests {
    use super::*;

    #[tokio::test]
    async fn acp_creation_preserves_the_selected_tool_and_execution_type() {
        let (handler, _root) = crate::runtime_work::handler::tests::isolated_runtime_work_handler(
            "control-acp-create",
        );
        super::super::tests::seed(&handler, "source");
        let context = super::super::tests::context("source");
        for provider in ["acp-opencode", "acp-antigravity"] {
            let args = json!({
                "message":"Continue as a personal task",
                "options":{
                    "runtime":"acp",
                    "modelSelection":{
                        "modelName":"fixture-model",
                        "modelType":"runtime",
                        "options":{"providerInstanceId":provider,"nativeModelId":"fixture-model"}
                    }
                }
            });
            workbench_control::validate_arguments("create_conversation", &args).unwrap();
            let intent = handler
                .control_creation_intent(&context, &args)
                .await
                .unwrap();
            assert_eq!(intent["runtime"], "acp");
            assert_eq!(
                intent["modelSelection"]["options"]["providerInstanceId"],
                provider
            );
            assert_eq!(intent["bot"][0]["shell_type"], "Acp");
            assert_eq!(intent["executionRequest"]["bot"], intent["bot"]);
        }
    }

    #[tokio::test]
    async fn independent_acp_task_inherits_native_provider_without_a_catalog_selection() {
        let (handler, _root) = crate::runtime_work::handler::tests::isolated_runtime_work_handler(
            "control-acp-inherit",
        );
        let mut source = super::super::tests::seed(&handler, "source");
        source.runtime = "acp".into();
        source.runtime_handle = json!({
            "runtime":"acp",
            "providerInstanceId":"acp-opencode",
            "executionRequest":{"model_config":{"model_id":"native-model"}}
        });
        handler.store.upsert_task(source);

        let args = json!({"message":"Start an independent task"});
        workbench_control::validate_arguments("create_conversation", &args).unwrap();
        let context = super::super::tests::context("source");
        let intent = handler
            .control_creation_intent(&context, &args)
            .await
            .unwrap();
        let compiled = handler.compile_creation_intent(intent).await.unwrap();
        assert_eq!(compiled["providerInstanceId"], "acp-opencode");
        let request = execution_request(&compiled).unwrap();
        assert_eq!(request.model_config["model_id"], "native-model");
        assert!(request.new_session);
        assert_ne!(request.task_id, "source");

        let conflicting = json!({
            "message":"Start an independent task",
            "options":{
                "providerInstanceId":"acp-opencode",
                "modelOptions":{"providerInstanceId":"acp-antigravity"}
            }
        });
        workbench_control::validate_arguments("create_conversation", &conflicting).unwrap();
        let error = handler
            .control_creation_intent(&context, &conflicting)
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_creation_options");
    }

    #[test]
    fn conflicting_acp_instances_are_rejected_before_creation() {
        let normalized = super::super::super::creation::normalized_selection;
        let mut intent = json!({
            "runtime":"acp",
            "providerInstanceId":"left",
            "modelSelection":{
                "modelName":"shared",
                "options":{"providerInstanceId":"right"}
            }
        });
        assert_eq!(
            normalized(&intent).unwrap_err().code,
            "invalid_creation_options"
        );

        intent["providerInstanceId"] = json!("right");
        intent["modelOptions"] = json!({"providerInstanceId":"left"});
        assert_eq!(
            normalized(&intent).unwrap_err().code,
            "invalid_creation_options"
        );

        intent["modelOptions"] = json!({});
        assert_eq!(
            normalized(&intent).unwrap().unwrap()["options"]["providerInstanceId"],
            "right"
        );
    }

    #[test]
    fn acp_model_resolution_accepts_an_exact_provider() {
        let query = json!({"name":"fixture-model","runtime":"acp","provider":"acp-opencode"});
        workbench_control::validate_arguments("resolve_model", &query).unwrap();
        assert!(workbench_control::validate_arguments(
            "resolve_model",
            &json!({"name":"fixture-model","runtime":"unknown-runtime"})
        )
        .is_err());
    }
}
