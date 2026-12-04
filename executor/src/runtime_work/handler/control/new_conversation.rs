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
        let creation_gate = self.task_send_gate(&format!("control-create:{device}:{task}"));
        let _guard = creation_gate.lock().await;
        let fingerprint = creation_fingerprint(&device, &args);
        if let Some(key) = request_key.as_deref() {
            if let Some(existing) =
                self.creation_journal_begin(&device, &task, key, &fingerprint)?
            {
                return match existing {
                    CreationReplay::Response(response) => Ok(response),
                    CreationReplay::Rollback(binding) => {
                        self.control_discard_creation(
                            context,
                            Some(&binding),
                            &device,
                            &task,
                            Some(key),
                        )
                        .await?;
                        Ok(json!({
                            "accepted":false,"duplicate":true,"status":"rejected",
                            "conversation_id":workbench_control::conversation_id(&device, &task),
                            "device_id":device,"taskId":task
                        }))
                    }
                };
            }
        }
        let binding_result = self
            .prepare_creation_binding(context, &args, &mut intent, true)
            .await;
        let binding = match binding_result {
            Ok(binding) => binding,
            Err(error) => {
                if let Some(key) = request_key.as_deref() {
                    self.creation_journal_remove(&device, key)?;
                }
                return Err(error);
            }
        };
        // The Backend owns the binding lifecycle when it dispatches to a remote device.
        let mut rollback_binding = if backend_owned {
            None
        } else {
            binding
                .as_ref()
                .filter(|binding| binding["store"] == "local")
                .cloned()
        };
        let binding_requires_receipt = !backend_owned
            && binding
                .as_ref()
                .is_some_and(|space| space["store"] == "backend");
        if binding_requires_receipt {
            if let Some(key) = request_key.as_deref() {
                self.creation_journal_status(&device, key, "binding_pending", None)?;
            }
        }
        let result = self
            .control_dispatch_creation(
                context,
                intent,
                backend_owned,
                &mut rollback_binding,
                request_key.as_deref(),
            )
            .await;
        let mut result = match result {
            Ok(result) => result,
            Err(error) => {
                // A transport failure can follow acceptance. Keep the binding inspectable.
                let rejected = (!backend_owned
                    && (!binding_requires_receipt || rollback_binding.is_some())
                    && self.store.get_task(&task).is_none())
                    || error.code == "backend_request_rejected";
                if rejected {
                    self.control_discard_creation(
                        context,
                        rollback_binding.as_ref(),
                        &device,
                        &task,
                        request_key.as_deref(),
                    )
                    .await?;
                    return Err(error);
                }
                let retry_binding = binding_requires_receipt
                    && rollback_binding.is_none()
                    && error.code != "backend_creation_conflict"
                    && request_key.is_some();
                if retry_binding {
                    return Err(AppIpcError::new(
                        error.code,
                        format!(
                            "{}; retry with the same request_key to recover the project binding",
                            error.message
                        ),
                    ));
                }
                if let Some(key) = request_key.as_deref() {
                    self.creation_journal_status(&device, key, "unknown", None)?;
                }
                return Err(AppIpcError::new(
                    error.code,
                    format!(
                        "{}; creation acceptance is unknown for conversation {} (device {}, task {}). Check its state before retrying.",
                        error.message,
                        workbench_control::conversation_id(&device, &task),
                        device,
                        task
                    ),
                ));
            }
        };
        let response_error = if result["accepted"].as_bool().is_none() {
            Some("Invalid creation response")
        } else if result["accepted"] == true
            && (result["taskId"] != task || result["deviceId"] != device)
        {
            Some("Runtime created a different conversation from the requested binding")
        } else {
            None
        };
        if let Some(error) = response_error {
            if let Some(key) = request_key.as_deref() {
                self.creation_journal_status(&device, key, "unknown", None)?;
            }
            return Err(AppIpcError::new("invalid_response", error));
        }
        if result["accepted"] == false || result["success"] == false {
            self.control_discard_creation(
                context,
                rollback_binding.as_ref(),
                &device,
                &task,
                request_key.as_deref(),
            )
            .await?;
        }
        result.as_object_mut().unwrap().remove("runtimeHandle");
        result["conversation_id"] = json!(workbench_control::conversation_id(&device, &task));
        result["device_id"] = json!(device);
        if let Some(binding) = binding {
            result["project_space"] = binding
        }
        if result["accepted"] == true && result["success"] != false {
            emit_runtime_work_changed(&self.event_tx, &device, &task);
            if let Some(key) = request_key.as_deref() {
                self.creation_journal_status(&device, key, "accepted", Some(result.clone()))?;
            }
        }
        Ok(result)
    }

    async fn control_dispatch_creation(
        &self,
        context: &ControlContext,
        mut intent: Value,
        backend_owned: bool,
        rollback_binding: &mut Option<Value>,
        request_key: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        if backend_owned {
            let fields = intent.as_object_mut().unwrap();
            fields.remove("executionRequest");
            fields.remove("inheritModelConfiguration");
            intent["compileOnDevice"] = json!(true);
            return self
                .control_backend(context, "/runtime-work/create", intent)
                .await;
        }
        let requires_materialization = intent.get("projectId").is_some()
            || intent["attachmentIds"]
                .as_array()
                .is_some_and(|ids| !ids.is_empty())
            || (intent["origin"]["projectStore"] != "local"
                && intent["cloudProjectId"].is_string());
        if requires_materialization {
            if intent["projectSpace"]["store"] == "backend" {
                intent["bindProjectSpace"] = json!(true);
            }
            intent = self
                .control_materialize_local(context, intent, true)
                .await?;
            let binding_id = intent.as_object_mut().unwrap().remove("projectBindingId");
            if let Some(binding_id) = binding_id {
                let mut binding = intent["projectSpace"].clone();
                binding["bindingId"] = binding_id;
                *rollback_binding = Some(binding);
            }
        }
        let intent = self.compile_creation_intent(intent).await?;
        if let Some(key) = request_key {
            self.creation_journal_status(&self.device_id, key, "dispatching", None)?;
        }
        self.create_task(intent).await
    }

    async fn control_discard_creation(
        &self,
        context: &ControlContext,
        rollback_binding: Option<&Value>,
        device: &str,
        task: &str,
        request_key: Option<&str>,
    ) -> Result<(), AppIpcError> {
        if let (Some(key), Some(binding)) = (request_key, rollback_binding) {
            // Persist the receipt before DELETE so an unconfirmed rollback can be retried.
            self.creation_journal_status(device, key, "rollback_pending", Some(binding.clone()))?;
        }
        self.control_rollback_creation_binding(context, rollback_binding, device, task)
            .await
            .map_err(|error| {
                if request_key.is_some() {
                    AppIpcError::new(
                        error.code,
                        format!("{}; retry with the same request_key to finish the project binding rollback", error.message),
                    )
                } else {
                    error
                }
            })?;
        if let Some(key) = request_key {
            self.creation_journal_remove(device, key)?;
        }
        Ok(())
    }

    async fn control_creation_intent(
        &self,
        context: &ControlContext,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let source = self.store.get_task(&context.task_id).ok_or_else(|| {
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
        let inherit_model =
            !explicit_model && device == self.device_id && runtime == source.runtime;
        let default_selection = if !inherit_model && !explicit_model {
            Some(
                self.control_default_model_selection(context, &device, &runtime)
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
            "deferred_worktree_source_path",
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
        request.bot = json!([{"id":0,"shell_type":if runtime == "claude_code" {"ClaudeCode"} else {"Codex"}}]);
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
    ) -> Result<Option<CreationReplay>, AppIpcError> {
        let path = self.creation_journal_path();
        let operation = creation_operation_id(device, key);
        let existing = workbench_control::journal::transact(&path, |state| {
            ensure_creations(state);
            let creations = state["creations"].as_object_mut().unwrap();
            if let Some(existing) = creations.get(&operation) {
                if existing["fingerprint"] != fingerprint || existing["task"] != task {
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
        if existing["status"] == "binding_pending" {
            return Ok(None);
        }
        if existing["status"] == "rollback_pending" {
            let binding = &existing["result"];
            if binding["store"] == "local"
                || binding["bindingId"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty())
            {
                return Ok(Some(CreationReplay::Rollback(binding.clone())));
            }
            return Err(AppIpcError::new(
                "invalid_configuration",
                "The pending project binding rollback has no receipt",
            ));
        }
        if existing["result"].is_object() {
            let mut result = existing["result"].clone();
            result["duplicate"] = json!(true);
            return Ok(Some(CreationReplay::Response(result)));
        }
        Ok(Some(CreationReplay::Response(json!({
            "accepted":false,
            "duplicate":true,
            "status":existing["status"],
            "message":"Creation acceptance is unknown. Inspect conversation_id; retry only with a new request_key if the conversation does not exist.",
            "conversation_id":workbench_control::conversation_id(device, task),
            "device_id":device,
            "taskId":task
        }))))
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

#[derive(Debug)]
enum CreationReplay {
    Response(Value),
    Rollback(Value),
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
    let (mut pending_rollbacks, mut recent): (Vec<_>, Vec<_>) = creations
        .iter()
        .partition(|(_, row)| row["status"] == "rollback_pending");
    let mut expired = Vec::new();
    // Successful or unrelated creations must not evict receipts pending cleanup.
    for entries in [&mut pending_rollbacks, &mut recent] {
        let excess = entries.len().saturating_sub(RETAINED);
        if excess > 0 {
            entries.sort_by_key(|(_, row)| row["created_at"].as_i64().unwrap_or_default());
            expired.extend(entries.iter().take(excess).map(|(key, _)| (*key).clone()));
        }
    }
    for key in expired {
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
    use crate::runtime_work::handler::control::tests::{context, seed};
    use axum::{http::StatusCode, routing::delete, Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn same_key_retries_the_exact_binding_rollback_without_dispatch() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        seed(&handler, "caller");
        let device = &handler.device_id;
        let key = "cleanup-retry";
        let task = deterministic_task_id(device, key);
        let args = json!({"request_key":key,"message":"Review the Issue",
            "options":{"modelId":"runtime-model"},
            "project_space":{"store":"backend","space_id":"42","item_id":"issue"}});
        let fingerprint = creation_fingerprint(device, &args);
        handler
            .creation_journal_begin(device, &task, key, &fingerprint)
            .unwrap();
        handler
            .creation_journal_status(device, key, "dispatching", None)
            .unwrap();

        let attempts = Arc::new(AtomicUsize::new(0));
        let expected = json!({"taskId":task,"deviceId":device,"bindingId":"receipt"});
        let app = Router::new().route(
            "/api/v1/runtime-tasks/cloud-context",
            delete({
                let attempts = attempts.clone();
                move |Json(body): Json<Value>| {
                    let expected = expected.clone();
                    let attempts = attempts.clone();
                    async move {
                        assert_eq!(body, expected);
                        match attempts.fetch_add(1, Ordering::SeqCst) {
                            0 => StatusCode::SERVICE_UNAVAILABLE,
                            _ => StatusCode::NO_CONTENT,
                        }
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut caller = context("caller");
        caller.request.backend_url = Some(format!("http://{}/api", listener.local_addr().unwrap()));
        caller.request.auth_token = Some("synthetic-token".into());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let binding =
            json!({"store":"backend","space_id":"42","item_id":"issue","bindingId":"receipt"});
        let error = handler
            .control_discard_creation(&caller, Some(&binding), device, &task, Some(key))
            .await
            .unwrap_err();
        assert_eq!(error.code, "backend_unavailable");
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        workbench_control::journal::transact(&handler.creation_journal_path(), |state| {
            let creations = state["creations"].as_object_mut().unwrap();
            creations
                .get_mut(&creation_operation_id(device, key))
                .unwrap()["created_at"] = json!(0);
            for index in 1..=100 {
                creations.insert(
                    format!("unrelated-{index}"),
                    json!({"created_at":index,"status":"accepted"}),
                );
            }
            prune_creations(creations);
            Ok(())
        })
        .unwrap();
        assert!(handler
            .creation_journal_begin(device, &task, key, "different")
            .is_err());
        let response = handler.control_create(&caller, args).await.unwrap();
        assert_eq!(response["accepted"], false);
        assert_eq!(response["status"], "rejected");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(handler.store.get_task(&task).is_none());
        assert!(handler
            .creation_journal_begin(device, &task, key, &fingerprint)
            .unwrap()
            .is_none());
        server.abort();
    }

    #[test]
    fn creation_journal_is_idempotent_and_rejects_argument_drift() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        assert!(handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .is_none());
        let CreationReplay::Response(preparing) = handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .unwrap()
        else {
            panic!("expected pending response");
        };
        assert_eq!(preparing["status"], "preparing");
        assert_eq!(preparing["accepted"], false);
        assert!(handler
            .creation_journal_begin("device", "task", "request", "different")
            .is_err());
        handler
            .creation_journal_status("device", "request", "binding_pending", None)
            .unwrap();
        assert!(handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .is_none());
        handler
            .creation_journal_status("device", "request", "dispatching", None)
            .unwrap();
        let CreationReplay::Response(dispatching) = handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .unwrap()
        else {
            panic!("expected dispatching response");
        };
        assert_eq!(dispatching["status"], "dispatching");
        handler
            .creation_journal_status(
                "device",
                "request",
                "accepted",
                Some(json!({"accepted":true,"taskId":"task","deviceId":"device"})),
            )
            .unwrap();
        let CreationReplay::Response(duplicate) = handler
            .creation_journal_begin("device", "task", "request", "fingerprint")
            .unwrap()
            .unwrap()
        else {
            panic!("expected accepted response");
        };
        assert_eq!(duplicate["accepted"], true);
        assert_eq!(duplicate["duplicate"], true);
    }
}
