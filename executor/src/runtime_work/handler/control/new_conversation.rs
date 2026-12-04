use super::*;
use sha2::{Digest, Sha256};

mod space_binding;

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_create(
        &self,
        context: &ControlContext,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        let child_creation = context.assistant_creation_only();
        let permissions = if child_creation {
            if args.as_object().is_some_and(|fields| {
                fields.keys().any(|key| {
                    !workbench_control::ASSISTANT_CHILD_CREATION_FIELDS.contains(&key.as_str())
                })
            }) {
                return Err(AppIpcError::new(
                    "invalid_creation_options",
                    "Assistant children inherit their device, workspace, model and permissions",
                ));
            }
            self.assistant_child_permissions(context)?
        } else {
            None
        };
        let request_key = args["request_key"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(|key| {
                if child_creation {
                    deterministic_task_id(&context.task_id, key)
                } else {
                    key.to_owned()
                }
            });
        let device =
            string_field(&args["options"], "deviceId").unwrap_or_else(|| self.device_id.clone());
        if !child_creation && args.get("project_space").is_none() {
            self.control_assert_device_available(context, &device)
                .await?;
        }
        let task = match request_key.as_deref() {
            Some(key) => deterministic_task_id(&device, key),
            None => format!("runtime-{}", uuid::Uuid::new_v4()),
        };
        let child_gate = child_creation.then(|| self.assistant_child_gate(&task));
        let _child_guard = match child_gate.as_ref() {
            Some(gate) => Some(gate.lock().await),
            None => None,
        };
        let backend_owned = device != self.device_id;
        let fingerprint = creation_fingerprint(&device, &args);
        if let Some(key) = request_key.as_deref() {
            let existing = self.creation_journal_begin(&device, &task, key, &fingerprint)?;
            if let Some(receipt) = existing
                .as_ref()
                .filter(|receipt| !child_creation || receipt["accepted"] == true)
            {
                return Ok(receipt.clone());
            }
            if child_creation {
                if let Some(child) = self.local_task_link(&task) {
                    let initial = &child.runtime_handle
                        [super::super::super::stand_in_task_permissions::ASSISTANT_CHILD_INITIAL];
                    let matches_fingerprint = initial["creationFingerprint"].as_str().map_or_else(
                        || {
                            initial["prompt"] == args["message"]
                                && args
                                    .get("title")
                                    .is_none_or(|title| title == &json!(child.title))
                        },
                        |saved| saved == fingerprint,
                    );
                    if super::super::super::stand_in_task_permissions::assistant_child_parent(
                        &child,
                    ) != Some(context.task_id.as_str())
                        || child.runtime_handle["origin"]["userId"]
                            != context.request.extra["user_id"]
                        || child.runtime_handle["assistantChildCreation"] != true
                        || !matches_fingerprint
                    {
                        if existing.is_none() {
                            self.creation_journal_remove(&device, key)?;
                        }
                        return Err(AppIpcError::new(
                            "conflict",
                            "request_key belongs to an existing conversation",
                        ));
                    }
                    let mut receipt = if child.thread_id.is_some() {
                        json!({"success":true,"accepted":true,"taskId":task,"runtime":child.runtime})
                    } else {
                        self.resume_assistant_child_initial(&child).await?
                    };
                    receipt["conversation_id"] =
                        json!(workbench_control::conversation_id(&device, &task));
                    receipt["device_id"] = json!(device);
                    receipt["duplicate"] = json!(true);
                    self.creation_journal_status(&device, key, "accepted", Some(receipt.clone()))?;
                    return Ok(receipt);
                }
                if self.queue_restore_failed || self.has_assistant_child_command(&task) {
                    return Err(AppIpcError::new(
                        "command_recovery_required",
                        "The existing creation outcome could not be confirmed",
                    ));
                }
            }
        }
        let prepared = async {
            if child_creation {
                self.validate_stand_in_issue_request(&context.request)
                    .await
                    .map_err(|error| AppIpcError::new("permission_denied", error))?;
            }
            let mut intent = self
                .control_creation_intent(context, &args, &device, &task)
                .await?;
            if let Some(selection) = super::super::creation::normalized_selection(&intent)? {
                intent["modelId"] = selection["modelName"].clone();
                intent["modelType"] = selection["modelType"].clone();
                intent["modelOptions"] = selection["options"].clone();
                intent["modelSelection"] = selection;
            }
            Ok::<_, AppIpcError>(intent)
        }
        .await;
        let mut intent = match prepared {
            Ok(intent) => intent,
            Err(error) => {
                if let Some(key) = request_key.as_deref() {
                    self.creation_journal_remove(&device, key)?;
                }
                return Err(error);
            }
        };
        let binding_result = if child_creation {
            Ok(None)
        } else if backend_owned {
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
                let mut intent = self.compile_creation_intent(intent).await?;
                if child_creation {
                    intent["assistantChildCreationFingerprint"] = json!(fingerprint);
                    self.create_task_with_initial_permissions(
                        intent,
                        super::super::tasks::TaskStartInput::AssistantChild,
                        permissions,
                        None,
                    )
                    .await
                } else {
                    self.create_task(intent).await
                }
            }
            .await
        };
        let mut result = match result {
            Ok(result) => result,
            Err(error) => {
                // A transport failure can follow acceptance. Keep the binding inspectable.
                let rejected = (!backend_owned && self.store.get_task(&task).is_none())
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
        device: &str,
        task: &str,
    ) -> Result<Value, AppIpcError> {
        let not_found = || AppIpcError::new("not_found", "Calling conversation no longer exists");
        let source = if context.assistant_creation_only() {
            None
        } else {
            Some(
                self.store
                    .get_task(&context.task_id)
                    .ok_or_else(not_found)?,
            )
        };
        let (source_runtime, source_workspace, source_selection) = if let Some(source) = &source {
            (source.runtime.clone(), source.workspace_path.clone(), None)
        } else {
            self.store
                .read_task(&context.task_id, |link| {
                    (
                        link.runtime.clone(),
                        link.workspace_path.clone(),
                        link.runtime_handle.get("modelSelection").cloned(),
                    )
                })
                .ok_or_else(not_found)?
        };
        let mut intent = args.get("options").cloned().unwrap_or(json!({}));
        let explicit_model =
            intent.get("modelSelection").is_some() || intent.get("modelId").is_some();
        let runtime = string_field(&intent, "runtime").unwrap_or_else(|| source_runtime.clone());
        let inherit_model =
            !explicit_model && device == self.device_id && runtime == source_runtime;
        let default_selection = if !inherit_model && !explicit_model {
            Some(
                self.control_default_model_selection(context, &device, &runtime)
                    .await?,
            )
        } else {
            None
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
        let mut request = if context.assistant_creation_only() {
            let mut request = creation_identity(&context.request);
            // The active request already carries the selected model. The gateway
            // resolves that exact model and checks its grant on each provider call.
            request.model_config = context.request.model_config.clone();
            if let Some(selection) = source_selection {
                intent["modelSelection"] = selection;
            }
            intent["inheritModelConfiguration"] = json!(true);
            request
        } else if inherit_model {
            let inherited = self
                .control_execution_payload(
                    source
                        .as_ref()
                        .expect("source execution for personal control"),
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
        if context.assistant_creation_only() {
            use super::super::super::stand_in_task_permissions::{
                assistant_child_origin, ASSISTANT_CHILD_POLICY,
            };
            let (origin, policy, roots, instructions) = self
                .store
                .read_task(&context.task_id, |parent| {
                    (
                        assistant_child_origin(parent),
                        parent.runtime_handle[ASSISTANT_CHILD_POLICY].clone(),
                        json!(parent.runtime_workspace_roots),
                        json!(parent.project_instructions),
                    )
                })
                .ok_or_else(not_found)?;
            intent["origin"] = origin;
            if context.request.extra["origin"]["askBeforeAct"] == true {
                intent["origin"]["askBeforeAct"] = json!(true);
            }
            if intent["origin"]["assistantChildScope"]["privateDiscussion"] == true {
                intent["conversationContext"] = json!("private_discussion");
            }
            intent[ASSISTANT_CHILD_POLICY] = policy;
            intent["runtimeWorkspaceRoots"] = roots;
            intent["projectInstructions"] = instructions;
            for key in [
                "standInDelegation",
                "standInSchedule",
                "standInSourceBindings",
                "runtime_permission_profile",
                "runtime_command_approval",
            ] {
                if let Some(value) = context.request.extra.get(key) {
                    request.extra.insert(key.into(), value.clone());
                }
            }
        }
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
        if context.assistant_creation_only() {
            if let Some(plugins) = context.request.extra.get("project_plugin_ids") {
                request
                    .extra
                    .insert("project_plugin_ids".into(), plugins.clone());
            }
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
            intent["workspacePath"] = json!(source_workspace);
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

    #[tokio::test]
    async fn assistant_child_creation_preserves_source_and_policy_across_entries() {
        use super::super::super::super::stand_in_task_permissions as scope;

        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let issue = json!({"type":"issue_dispatch","cloudProjectId":"project",
            "loopItemId":"issue","publicConversation":true});
        let independent = json!({"type":"issue_dispatch","projectStore":"independent",
            "loopItemId":"issue","publicConversation":true});
        let bindings =
            json!({"standInSourceBindings":[{"recordId":"record","source":{"id":"selected"}}]});
        let role = json!({"userId":7,"sourceTaskId":"owner","roleDelegation":{"roles":["@owner"]}});
        for (number, (origin, extra, owner_issue, approval)) in [
            (issue.clone(), json!({}), true, Some("automatic")),
            (issue, json!({}), false, None),
            (independent, json!({}), true, Some("ai")),
            (json!({"type":"connection_work","workId":"work","sourceProvider":"git"}), bindings.clone(), false, None),
            (json!({"type":"connection_work","workId":"work","sourceProvider":"email"}), bindings.clone(), false, None),
            (json!({"type":"dingtalk_work","workId":"work","sourceProvider":"dingtalk"}), bindings, false, None),
            (json!({"type":"stand_in_schedule"}), json!({"standInSchedule":{"id":"scheduled"}}), false, None),
            (json!({"type":"stand_in_identity","initiatedBy":"stand_in_identity"}), json!({"source":{"source":"im","callback_id":"original-only"}}), false, None),
            (json!({"type":"stand_in_task","sourceTaskId":"owner","roleDelegation":role["roleDelegation"]}), json!({"standInDelegation":role}), false, Some("manual")),
        ].into_iter().enumerate() {
            let root_id = format!("source-{number}");
            let mut origin = origin;
            origin["userId"] = json!(7);
            origin["deviceId"] = json!(handler.device_id);
            origin["standInId"] = json!("@primary");
            origin["runtimeTaskId"] = json!(root_id);
            origin["askBeforeAct"] = json!(true);
            if origin["initiatedBy"].is_null() {
                origin["initiatedBy"] = json!("stand_in");
            }
            let permissions = approval.map(|mode| json!({
                "permissionMode":"workspace-write","commandApproval":mode,
            }));
            let policy = json!({"ownerIssueTurn":owner_issue,"permissions":permissions});
            let mut saved = extra;
            saved["user_id"] = json!(7);
            saved["origin"] = origin.clone();
            if owner_issue {
                saved["conversationContext"] = json!("private_discussion");
            }
            let mut parent = super::super::tests::seed(&handler, &root_id);
            parent.runtime_handle = json!({"origin":origin,"executionRequest":saved,
                "taskPermissions":permissions, scope::ASSISTANT_CHILD_POLICY:policy});
            handler.store.upsert_task(parent.clone());
            assert!(scope::assistant_child_creation_allowed(&parent, &handler.device_id), "{origin}");
            for depth in 1..=2 {
                let id = format!("{root_id}-child-{depth}");
                let mut request = runtime_event_request_from_link(&parent);
                request.assistant_child_creation = true;
                request.stand_in_task_permissions = scope::assistant_child_permissions(&parent);
                crate::runtime_work::api_context::bind_task_identity(
                    &mut request, &handler.device_id, &parent.local_task_id,
                );
                let context = ControlContext::from_request(&request).unwrap();
                assert!(context.assistant_creation_only());
                let intent = handler.control_creation_intent(
                    &context, &json!({"message":"delegate a child"}), &handler.device_id, &id,
                ).await.unwrap();
                assert!(scope::same_assistant_source(&intent["origin"], &origin));
                assert_eq!(scope::assistant_scope_root(&intent["origin"]), Some(root_id.as_str()));
                assert_eq!(intent["origin"]["askBeforeAct"], true);
                assert_eq!(intent[scope::ASSISTANT_CHILD_POLICY], policy);
                assert!(intent["executionRequest"]["source"]["callback_id"].is_null());
                for key in ["standInSchedule", "standInSourceBindings", "standInDelegation"] {
                    assert_eq!(intent["executionRequest"][key], saved[key]);
                }
                let mut child = RuntimeTaskLink::new_pending(
                    id.clone(), parent.workspace_path.clone(), id.clone(),
                );
                let compiled = handler.compile_creation_intent(intent).await.unwrap();
                assert_eq!(compiled["executionRequest"]["origin"], compiled["origin"]);
                assert!(compiled["executionRequest"]["localExecutionClaimId"].is_null());
                assert_eq!(compiled["executionRequest"]["conversationContext"], saved["conversationContext"]);
                child.runtime_handle = json!({"origin":compiled["origin"],"executionRequest":compiled["executionRequest"],
                    "taskPermissions":permissions, scope::ASSISTANT_CHILD_CREATION:true,
                    scope::ASSISTANT_CHILD_POLICY:policy});
                handler.store.admit_assistant_child(child.clone()).unwrap();
                assert_eq!(scope::assistant_child_parent(&child), Some(parent.local_task_id.as_str()));
                assert_eq!(scope::assistant_child_permissions(&child).map(|value| json!(value)), permissions);
                parent = child;
            }
            assert!(handler.store.can_start_assistant_child(&parent.local_task_id, &handler.device_id));
            if owner_issue {
                handler.store.update_task(&root_id, |root| {
                    root.runtime_handle["taskPermissions"]["permissionMode"] = json!("read-only");
                });
                assert!(!handler.store.can_start_assistant_child(&parent.local_task_id, &handler.device_id));
            }
            let mut invalid_origin = origin.clone();
            invalid_origin["dispatchRole"] = json!("manager");
            assert!(!scope::assistant_source_accepts_children(&invalid_origin, &saved, &root_id));
        }
    }

    #[tokio::test]
    async fn assistant_child_replay_survives_creation_journal_eviction() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let permissions = json!({"permissionMode":"full-access","commandApproval":"automatic"});
        let origin = json!({
            "type":"stand_in_task", "initiatedBy":"stand_in", "standInId":"@primary",
            "userId":7, "deviceId":handler.device_id, "sourceTaskId":"owner",
            "sourceDeviceId":"desktop", "roleDelegation":{"roles":["@owner","@primary"]}
        });
        let delegation = json!({"userId":7,"sourceTaskId":"owner","sourceDeviceId":"desktop",
            "roleDelegation":origin["roleDelegation"]});
        let mut parent = super::super::tests::seed(&handler, "caller");
        parent.runtime_handle = json!({"origin":origin,"taskPermissions":permissions,
            "executionRequest":{"user_id":7,"standInDelegation":delegation}});
        handler.store.upsert_task(parent);
        let mut request: ExecutionRequest = serde_json::from_value(json!({
            "user_id":7,"origin":origin,"standInDelegation":delegation
        }))
        .unwrap();
        request.stand_in_task_permissions = serde_json::from_value(permissions).ok();
        request.assistant_child_creation = true;
        crate::runtime_work::api_context::bind_task_identity(
            &mut request,
            &handler.device_id,
            "caller",
        );
        let context = ControlContext::from_request(&request).unwrap();
        let key = "stable-key";
        let args = json!({"message":"create a child","request_key":key});
        let task = deterministic_task_id(&handler.device_id, &deterministic_task_id("caller", key));
        let mut child = super::super::tests::seed(&handler, &task);
        child.thread_id = Some("existing-child-thread".into());
        child.runtime_handle = json!({
            "origin":{"userId":7,"sourceTaskId":"caller"},
            "assistantChildCreation":true,
            "assistantChildInitial":{"creationFingerprint":creation_fingerprint(&handler.device_id, &args)}
        });
        handler.store.upsert_task(child);

        assert_eq!(
            handler
                .control_create(&context, json!({"message":"different","request_key":key}))
                .await
                .unwrap_err()
                .code,
            "conflict"
        );
        let receipt = handler.control_create(&context, args).await.unwrap();
        assert_eq!(receipt["taskId"], task);
        assert_eq!(receipt["duplicate"], true);
        assert_eq!(
            handler.local_task_link(&task).unwrap().thread_id.as_deref(),
            Some("existing-child-thread")
        );
        assert!(!handler.has_assistant_child_command(&task));
    }

    #[tokio::test]
    async fn accepted_creation_replays_without_resolving_unavailable_cloud_model() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let mut source = super::super::tests::seed(&handler, "caller");
        source.runtime_handle["modelSelection"] = json!({
            "modelName":"cloud-model", "modelType":"public",
            "options":{"weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"7"}
        });
        handler.store.upsert_task(source);
        let context = super::super::tests::context("caller");
        let args = json!({"message":"create a child", "request_key":"stable-key"});
        let task = deterministic_task_id(&handler.device_id, "stable-key");
        let receipt = json!({"accepted":true,"taskId":task,"deviceId":handler.device_id});
        handler
            .creation_journal_begin(
                &handler.device_id,
                &task,
                "stable-key",
                &creation_fingerprint(&handler.device_id, &args),
            )
            .unwrap();
        handler
            .creation_journal_status(
                &handler.device_id,
                "stable-key",
                "accepted",
                Some(receipt.clone()),
            )
            .unwrap();
        let replay = handler.control_create(&context, args).await.unwrap();
        assert_eq!(
            replay,
            json!({"accepted":true,"taskId":task,"deviceId":handler.device_id,"duplicate":true})
        );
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
