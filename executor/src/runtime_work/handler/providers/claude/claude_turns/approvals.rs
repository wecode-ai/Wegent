// SPDX-License-Identifier: Apache-2.0
//! Bind shell permissions and form requests to their exact live desktop turn.
use super::*;
use std::{future::Future, pin::Pin};
use wegent_claude_harness::permission::ToolApproval;

const APPROVAL_TIMEOUT: Duration = Duration::from_secs(300);

// Native Claude approvals can prompt for tools but cannot enforce a filesystem
// sandbox. Protected tasks use their own broker and are checked separately.
pub(super) fn validate_workspace_access(request: &ExecutionRequest) -> Result<(), AppIpcError> {
    if request.stand_in_task_permissions.is_some() {
        return Ok(());
    }
    // The canonical device envelope serializes absent fields as JSON null.
    for key in ["runtime_permission_profile", "runtimePermissionProfile"] {
        if request.extra.get(key).is_some_and(|profile| {
            !profile.is_null() && profile != CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE
        }) {
            return Err(AppIpcError::permission_denied(
                "Claude Code cannot enforce the selected workspace permissions",
            ));
        }
    }
    Ok(())
}

pub(super) fn configure_tool_review(request: &mut ExecutionRequest) {
    // Older drafts can carry the shared AI default. Without a native reviewer,
    // forward tool decisions to the owner. Keep native plan mode restrictive.
    let review = crate::runtime_work::stand_in_requires_confirmation(request)
        || (request
            .extra
            .get("claude_permission_mode")
            .and_then(Value::as_str)
            != Some("plan")
            && request
                .extra
                .get("runtime_command_approval")
                .is_some_and(|mode| mode != "automatic"));
    request
        .extra
        .insert("claude_tool_approval".into(), json!(review));
}

struct AcpApprovalContext {
    fields: Map<String, Value>,
    revocation: Option<tokio::sync::watch::Receiver<bool>>,
}

#[derive(Clone, Copy)]
pub(in crate::runtime_work::handler) struct TaskApprovalAuthority {
    permissions: Option<crate::protocol::StandInTaskPermissions>,
    revision: Option<uuid::Uuid>,
    requires_task_link: bool,
}

impl TaskApprovalAuthority {
    pub(in crate::runtime_work::handler) fn allows(self, link: Option<&RuntimeTaskLink>) -> bool {
        use crate::runtime_work::stand_in_task_permissions::{
            task_permission_revision, task_permission_state,
        };

        let Some(link) = link else {
            return !self.requires_task_link && self.permissions.is_none();
        };
        let (current, required) = task_permission_state(link);
        link.status != "archived"
            && self.revision.is_some()
            && task_permission_revision(link) == self.revision
            && current == self.permissions
            && (!required || current.is_some())
    }
}

struct ShellAnswer {
    answers: Value,
    content: Option<Value>,
}

enum ShellInput {
    Url,
    Approval { allow_once: bool },
    Form(crate::agents::elicitation_form::Form),
}

pub(in crate::runtime_work::handler) struct PendingApproval {
    runtime: &'static str,
    input: ShellInput,
    turn: String,
    deadline: i64,
    transcript: Arc<Mutex<TurnTranscript>>,
    revocation: Option<tokio::sync::watch::Receiver<bool>>,
    authority: Option<TaskApprovalAuthority>,
    answer: Option<oneshot::Sender<Option<ShellAnswer>>>,
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn respond_scoped_personal_approval(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let account_scope = super::super::transcript_sync::require_sync_account_scope(&payload)?;
        let requested_task = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::bad_request("taskId is required"))?;
        let task = self.canonical_local_task_id(&requested_task);
        let response = request_user_input_response(&payload)
            .filter(|response| response["delivery"] != "async")
            .ok_or_else(|| {
                AppIpcError::new(
                    "invalid_sync_approval",
                    "An active tool approval is required",
                )
            })?;
        if self.store.read_task(&task, |link| {
            link.runtime == "acp" || is_claude_runtime(&link.runtime)
        }) == Some(false)
        {
            return Err(AppIpcError::new(
                "invalid_sync_approval",
                "This execution tool uses a different approval flow",
            ));
        }
        self.respond_to_shell_approval(&task, &response, true, Some(account_scope))
    }

    pub(in crate::runtime_work::handler) fn pending_claude_approval_message(
        &self,
        task: &str,
    ) -> Option<Value> {
        let active = self.active_local_executions.lock().ok()?;
        let execution = active.get(task).filter(|control| !control.stop_requested)?;
        let pending = execution.claude_approvals.values().next()?;
        let blocks = pending.transcript.lock().ok()?.blocks();
        Some(json!({
            "id":format!("{task}:assistant:{}", pending.turn),"taskId":task,"role":"assistant",
            "content":"","status":"running","runtimeStatus":"running","subtaskId":pending.turn,
            "turnId":pending.turn,"blocks":blocks,"createdAt":blocks.first()?.get("timestamp")
        }))
    }

    pub(in crate::runtime_work::handler) fn respond_to_shell_approval(
        &self,
        task: &str,
        response: &Value,
        owner: bool,
        account_scope: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let rejected = || json!({"success": false, "accepted": false, "code": "stale_request_user_input", "taskId": task});
        if !owner {
            return Ok(rejected());
        }
        let mut active = self.active_local_executions.lock().unwrap();
        let Some(execution) = active
            .get_mut(task)
            .filter(|execution| !execution.stop_requested)
        else {
            return Ok(rejected());
        };
        let Some(pending) = response["requestId"]
            .as_str()
            .and_then(|id| execution.claude_approvals.get_mut(id))
        else {
            return Ok(rejected());
        };
        // Hold the lease observation through publishing the answer. Revocation
        // and releasing approval must have a single order.
        let revoked = pending.revocation.as_ref().map(|binding| binding.borrow());
        if pending.answer.is_none()
            || response["interactionScope"] != pending.turn
            || now_ms() >= pending.deadline
            || pending.transcript.lock().unwrap().closed
            || revoked.as_deref() == Some(&true)
        {
            return Ok(rejected());
        }
        let Some(answers) = response["answers"].as_object() else {
            return Ok(rejected());
        };
        let answer = if answers.is_empty() {
            None
        } else {
            if let ShellInput::Approval { allow_once } = pending.input {
                let choice = &response["answers"];
                if choice != &json!({"__mcp_approval":{"answers":["Decline"]}})
                    && !(allow_once && choice == &json!({"__mcp_approval":{"answers":["Allow"]}}))
                {
                    return Ok(rejected());
                }
            }
            let content = if let ShellInput::Form(form) = &pending.input {
                let Some(content) = form.content(&response["answers"]) else {
                    return Ok(rejected());
                };
                Some(content)
            } else {
                None
            };
            Some(ShellAnswer {
                answers: response["answers"].clone(),
                content,
            })
        };
        let publish = |current: bool| -> Result<bool, AppIpcError> {
            if !current {
                if let Some(answer) = pending.answer.take() {
                    let _ = answer.send(None);
                }
                return Ok(false);
            }
            // The provider may finish as soon as this response is released.
            self.store
                .record_shell_approval_scope(task, &pending.turn, account_scope)
                .map_err(|_| {
                    AppIpcError::new(
                        "transcript_write_failed",
                        "Could not persist the tool approval's synchronization scope",
                    )
                })?;
            Ok(pending
                .answer
                .take()
                .is_some_and(|sender| sender.send(answer).is_ok()))
        };
        let sent = if let Some(authority) = pending.authority {
            // A permission update and release of a Claude decision have a single order.
            self.store
                .with_loaded_task(task, |link| publish(authority.allows(link)))
                .unwrap_or(Ok(false))?
        } else {
            publish(true)?
        };
        if !sent {
            return Ok(rejected());
        }
        Ok(
            json!({"success":true,"accepted":true,"taskId":task,"deviceId":self.device_id,"runtime":pending.runtime}),
        )
    }
}

struct ApprovalLease<'a> {
    sink: &'a ShellRuntimeEventSink,
    id: String,
    item: Value,
    status: &'static str,
}

impl ShellRuntimeEventSink {
    pub(in crate::runtime_work::handler) fn finish_transcript(&self) -> Vec<Value> {
        let mut transcript = self.transcript.lock().unwrap();
        transcript.closed = true;
        // A cancelled process aborts its permission futures asynchronously. Close their
        // cards before persisting the final message, even if their Drop runs later.
        for block in transcript.blocks.values_mut() {
            let Some(payload) = block.get_mut("render_payload") else {
                continue;
            };
            if payload["kind"] != "request_user_input" || payload["interactionStatus"] != "pending"
            {
                continue;
            }
            let settled = now_ms();
            payload["interactionStatus"] = json!(if payload["expiresAtUnixMs"]
                .as_i64()
                .is_some_and(|ms| ms <= settled)
            {
                "expired"
            } else {
                "cancelled"
            });
            payload["settledAtUnixMs"] = json!(settled);
            block["status"] = json!("done");
            self.emit(
                "response.block.updated",
                json!({"block_id":block["id"],"updates":block}),
            );
        }
        transcript.blocks()
    }
}

impl ApprovalLease<'_> {
    fn publish(&self, created: bool) {
        let sink = self.sink;
        let block = crate::runtime_work::codex_user_input::interaction_block(&self.item, false);
        let (kind, data) = if created {
            ("response.block.created", json!({"block":block}))
        } else {
            (
                "response.block.updated",
                json!({"block_id":block["id"],"updates":block}),
            )
        };
        let builder =
            ResponsesEventBuilder::new(&sink.request.task_id, &sink.request.subtask_id, "");
        let event = builder.envelope(kind, data.clone());
        let mut transcript = sink.transcript.lock().unwrap();
        if transcript.closed {
            return;
        }
        transcript.approval_expired |= self.status == "expired";
        transcript.record(&event);
        sink.emit(kind, data);
    }
}

impl Drop for ApprovalLease<'_> {
    fn drop(&mut self) {
        let handler = &self.sink.handler;
        let _lifecycle = handler.stand_in_lifecycle_gate.lock().unwrap();
        let mut active = handler.active_local_executions.lock().unwrap();
        let Some(execution) = active
            .get_mut(&self.sink.local_task_id)
            .filter(|control| control.execution_id == self.sink.execution_id)
        else {
            return;
        };
        execution.claude_approvals.remove(&self.id);
        self.item["renderPayload"]["interactionStatus"] = json!(self.status);
        self.item["renderPayload"]["settledAtUnixMs"] = json!(now_ms());
        if self.item["renderPayload"]["interactionKind"] == "mcp_url" {
            self.item["renderPayload"]["url"] = Value::Null;
        }
        self.publish(false);
        if execution.claude_approvals.is_empty() {
            handler.set_interaction_status_under_gate(&self.sink.local_task_id, None);
        }
    }
}

impl ToolApproval for ShellRuntimeEventSink {
    fn spawn<'a>(
        &'a self,
        command: &'a mut tokio::process::Command,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<wegent_subprocess::GroupedChild>> + Send + 'a>>
    {
        Box::pin(async move {
            // Dispatch and edits take the arrangement gate before the task gate.
            let _schedule = self
                .handler
                .lock_schedule_operation_for_request(&self.request)
                .await;
            // Use the setter's gate through process creation, including resume retries.
            let gate = self
                .handler
                .task_send_gate_for_canonical_id(&self.local_task_id);
            let _guard = gate.lock().await;
            self.handler
                .validate_protected_schedule_authority(&self.request, &self.local_task_id)
                .map_err(|error| {
                    std::io::Error::new(std::io::ErrorKind::PermissionDenied, error)
                })?;
            // Permission edits commit into this same live task index under the gate.
            if !self
                .handler
                .store
                .with_loaded_task(&self.local_task_id, |link| {
                    self.task_approval_authority().allows(link)
                })
                .unwrap_or(false)
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Claude Code execution authorization changed before launch",
                ));
            }
            let active = self.handler.active_local_executions.lock().unwrap();
            if !active.get(&self.local_task_id).is_some_and(|control| {
                control.execution_id == self.execution_id && !control.stop_requested
            }) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "Claude Code execution was cancelled before launch",
                ));
            }
            wegent_subprocess::GroupedChild::spawn(command)
        })
    }

    fn native_mcp_policy(&self, server: &str, tool: &str) -> bool {
        crate::agents::managed_mcp_keeps_native_policy(&self.request, server, tool)
    }

    fn decide(
        &self,
        id: String,
        tool: String,
        input: Value,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        let question = format!("{tool}\n{input}");
        self.decide_shell_tool(id, tool, input, question, None, true)
    }
}

impl ShellRuntimeEventSink {
    pub(in crate::runtime_work::handler) fn task_approval_authority(
        &self,
    ) -> TaskApprovalAuthority {
        TaskApprovalAuthority {
            permissions: self.request.stand_in_task_permissions,
            revision: self.permission_revision,
            requires_task_link: self.requires_task_link,
        }
    }

    pub(in crate::runtime_work::handler) fn approval_expired(&self) -> bool {
        self.transcript.lock().unwrap().approval_expired
    }

    pub(in crate::runtime_work::handler) fn decide_acp(
        &self,
        id: String,
        mut tool_call: Value,
        allow_once: bool,
        revocation: Option<tokio::sync::watch::Receiver<bool>>,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        let title = string_field(&tool_call, "title").unwrap_or_else(|| "Tool".into());
        let mut context = Map::new();
        for (source, target) in [("kind", "toolKind"), ("toolCallId", "toolCallId")] {
            if let Some(value) = string_field(&tool_call, source) {
                context.insert(target.into(), json!(value));
            }
        }
        let mut input = Map::new();
        for key in ["rawInput", "locations"] {
            if let Some(value) = tool_call.get_mut(key) {
                input.insert(key.into(), value.take());
            }
        }
        self.decide_shell_tool(
            id,
            title.clone(),
            Value::Object(input),
            title,
            Some(AcpApprovalContext {
                fields: context,
                revocation,
            }),
            allow_once,
        )
    }

    fn decide_shell_tool(
        &self,
        id: String,
        tool: String,
        input: Value,
        question: String,
        tool_context: Option<AcpApprovalContext>,
        allow_once: bool,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async move {
            let mut options = Vec::with_capacity(2);
            if allow_once {
                options.push(json!({"label":"Allow","description":"Allow this call once."}));
            }
            options.push(json!({"label":"Decline","description":"Deny this call."}));
            let header = (question != tool).then_some(tool.as_str());
            let mut payload = json!({
                "toolName":tool,"toolTitle":tool,"toolArguments":input,
                "questions":[{"id":"__mcp_approval","header":header,"question":question,"options":options}]
            });
            let revocation = tool_context.and_then(|context| {
                payload.as_object_mut().unwrap().extend(context.fields);
                context.revocation
            });
            self.request_shell_input(id, payload, ShellInput::Approval { allow_once }, revocation)
                .await
                .is_some_and(|answers| answers["__mcp_approval"]["answers"][0] == "Allow")
        })
    }

    pub(in crate::runtime_work::handler) async fn elicit(
        &self,
        id: String,
        params: Value,
        revocation: tokio::sync::watch::Receiver<bool>,
    ) -> Value {
        if params["mode"] == "url" {
            use crate::agents::elicitation_url;
            let Some(payload) = elicitation_url::request_params(&params) else {
                return json!({"action":"cancel"});
            };
            let answers = self
                .request_shell_input(id, payload, ShellInput::Url, Some(revocation))
                .await;
            return elicitation_url::response_result(&json!({"answers": answers}));
        }
        let schema = &params["requestedSchema"];
        let mut questions = Vec::new();
        let form = crate::agents::elicitation_form::Form::new(schema, Some(&mut questions));
        if questions.is_empty() || questions.iter().any(|q| q["id"] == "__mcp_approval") {
            return json!({"action":"cancel"});
        }
        let payload = json!({"message":params["message"], "questions":questions});
        let Some(content) = self
            .request_shell_input(id, payload, ShellInput::Form(form), Some(revocation))
            .await
        else {
            return json!({"action":"cancel"});
        };
        json!({"action":"accept", "content":content})
    }

    async fn request_shell_input(
        &self,
        id: String,
        mut payload: Value,
        input: ShellInput,
        revocation: Option<tokio::sync::watch::Receiver<bool>>,
    ) -> Option<Value> {
        let (sender, receiver) = oneshot::channel();
        let created = now_ms();
        let deadline = created + APPROVAL_TIMEOUT.as_millis() as i64;
        let turn = &self.request.subtask_id;
        payload["kind"] = json!("request_user_input");
        payload["requestId"] = json!(id);
        payload["interactionScope"] = json!(turn);
        payload["interactionStatus"] = json!("pending");
        if !matches!(input, ShellInput::Url) {
            payload["interactionKind"] = json!("mcp_form");
        }
        payload["expiresAtUnixMs"] = json!(deadline);
        let item = json!({"id":format!("request-user-input-{id}"),"createdAt":created,"renderPayload":payload});
        let mut lease;
        {
            let _lifecycle = self.handler.stand_in_lifecycle_gate.lock().unwrap();
            let mut active = self.handler.active_local_executions.lock().unwrap();
            let execution = active.get_mut(&self.local_task_id).filter(|control| {
                control.execution_id == self.execution_id && !control.stop_requested
            })?;
            if self.transcript.lock().unwrap().closed {
                return None;
            }
            let std::collections::hash_map::Entry::Vacant(slot) =
                execution.claude_approvals.entry(id.clone())
            else {
                return None;
            };
            slot.insert(PendingApproval {
                runtime: self.runtime,
                input,
                turn: turn.clone(),
                deadline,
                transcript: self.transcript.clone(),
                revocation,
                authority: (self.runtime == "claude_code" || self.requires_task_link)
                    .then(|| self.task_approval_authority()),
                answer: Some(sender),
            });
            lease = ApprovalLease {
                sink: self,
                id,
                item,
                status: "cancelled",
            };
            self.handler.set_interaction_status_under_gate(
                &self.local_task_id,
                Some(INTERACTION_WAITING_FOR_USER_INPUT),
            );
            lease.publish(true);
        }
        match tokio::time::timeout(APPROVAL_TIMEOUT, receiver).await {
            Ok(Ok(Some(ShellAnswer { answers, content }))) => {
                lease.status = "answered";
                lease.item["renderPayload"]["response"] =
                    json!({"requestId":lease.id,"interactionScope":turn,"answers":answers});
                Some(content.unwrap_or(answers))
            }
            Err(_) => {
                lease.status = "expired";
                None
            }
            Ok(Ok(None) | Err(_)) => None,
        }
    }
}
