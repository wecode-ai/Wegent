// SPDX-License-Identifier: Apache-2.0

//! Link the caller's own running conversation without starting another execution.
use super::*;
use crate::task_runtime::TaskRuntimeError;
use crate::workbench_control::ControlContext;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, Weak};
use wegent_local_task_store::store::DEFAULT_WORK_ITEM_PROJECT_ID;

pub(super) const NAME: &str = "link_current_task";
pub(super) const UNLINK: &str = "unlink_current_task";

#[derive(Debug, Clone, Default)]
pub(super) enum Change {
    #[default]
    Original,
    Linked(Binding),
    Cleared,
}

// Serialize the writer receipt, local restoration and publication together,
// including overlapping MCP sessions for the same device and task.
type TaskKey = (String, String);
static CHANGES: LazyLock<Mutex<HashMap<TaskKey, Weak<TaskChanges>>>> =
    LazyLock::new(Mutex::default);

#[derive(Debug)]
struct TaskChanges {
    key: TaskKey,
    // A failed restoration pins this entry until retry or session release.
    gate: tokio::sync::Mutex<Option<PendingUnlink>>,
}

#[derive(Debug)]
struct PendingUnlink {
    owner: Weak<Mutex<Selection>>,
    project: String,
    item: String,
    // Only an uncertain conditional delete may still need to run.
    expected: Option<String>,
}

impl TaskChanges {
    fn for_task(key: TaskKey) -> Result<Arc<Self>, String> {
        let mut changes = CHANGES.lock().map_err(|_| "Task binding unavailable")?;
        if let Some(active) = changes.get(&key).and_then(Weak::upgrade) {
            return Ok(active);
        }
        let active = Arc::new(Self {
            key: key.clone(),
            gate: Default::default(),
        });
        changes.insert(key, Arc::downgrade(&active));
        Ok(active)
    }
}

impl Drop for TaskChanges {
    fn drop(&mut self) {
        let mut changes = CHANGES.lock().unwrap_or_else(|error| error.into_inner());
        if changes
            .get(&self.key)
            .is_some_and(|entry| std::ptr::eq(entry.as_ptr(), self))
        {
            changes.remove(&self.key);
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct CurrentTask {
    address: RuntimeTaskAddress,
    // MCP requests clone the session context. Only share the updated defaults
    // within this conversation, never change its authorization grant.
    linked: Arc<Mutex<Selection>>,
}

#[derive(Debug, Default)]
struct Selection {
    change: Change,
    fallback: Change,
    pending_restore: Option<Arc<TaskChanges>>,
}

#[derive(Debug, Clone, Deserialize)]
pub(super) struct Binding {
    id: String,
    pub(super) cloud_project_id: String,
    pub(super) loop_item_id: Option<String>,
    #[serde(skip)]
    local: bool,
}

impl CurrentTask {
    pub(super) fn from_request(request: &ExecutionRequest) -> Option<Self> {
        let (device, task) = ControlContext::authorized_address(request)?;
        Some(Self {
            address: RuntimeTaskAddress {
                device_id: device.into(),
                task_id: task.into(),
                task_title: request
                    .extra
                    .get("runtimeTaskTitle")
                    .and_then(Value::as_str)
                    .map(|title| title.chars().take(255).collect()),
                backend_task_id: None,
                model_selection: None,
                execution_context: None,
                workflow_node_id: None,
            },
            linked: Arc::default(),
        })
    }

    pub(super) fn identity(&self) -> (String, String) {
        (self.address.device_id.clone(), self.address.task_id.clone())
    }

    fn local(&self, runtime: &TaskRuntime) -> Result<Option<Binding>, String> {
        match runtime.find_user_task_binding(&self.address.device_id, &self.address.task_id) {
            Ok(row) => Ok(Some(Binding {
                id: row.id,
                cloud_project_id: row.cloud_project_id,
                loop_item_id: row.loop_item_id,
                local: true,
            })),
            Err(TaskRuntimeError::TaskNotFound) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }
}

pub(super) fn allowed(context: &SpaceMcpRequestContext) -> bool {
    project_config::allowed(context)
        && context.current_task.is_some()
        && context.feedback_source.is_none()
}

pub(super) static DEFINITION: LazyLock<Value> = LazyLock::new(|| {
    definition(NAME,
    "Link this personal task to an existing Issue when requested. Keep other links. Use the returned Issue with get_current_context. Do not create a new task or repeat Issue creation.")
});
pub(super) static UNLINK_DEFINITION: LazyLock<Value> = LazyLock::new(|| {
    definition(UNLINK,
    "Remove only the requested Issue link from this personal task. Keep the task, Issue and all other links. Use the exact project and Issue ID.")
});

fn definition(name: &str, description: &str) -> Value {
    tool(
        name,
        description,
        json!({
            "type":"object","additionalProperties":false,
            "properties":{
                "space":project_config::space_schema(),
                "item_id":{"type":"string","minLength":1}
            },
            "required":["space","item_id"]
        }),
    )
}

#[derive(Deserialize)]
struct CloudContext {
    #[serde(flatten)]
    binding: Binding,
    loop_item: Option<Value>,
}

struct Cloud {
    client: reqwest::Client,
    base: String,
    token: String,
}

impl Cloud {
    async fn new(context: &SpaceMcpRequestContext) -> Result<Self, String> {
        let (url, token) = if let Some(caller) = &context.personal_project_catalog {
            let account = crate::workbench_control::configuration_connection(caller)
                .await
                .map_err(|_| "Could not verify the current conversation owner")?
                .ok_or("A connected personal account is required")?;
            (account.backend_url, account.auth_token)
        } else {
            context
                .backend_url
                .clone()
                .zip(context.auth_token.clone())
                .ok_or("A connected account is required to verify the Issue link")?
        };
        Ok(Self {
            client: reqwest::Client::new(),
            base: crate::agents::runtime_capabilities::api_url(&url, "/api/v1")?,
            token,
        })
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<reqwest::Response, String> {
        request
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|e| e.to_string())
    }

    async fn current(&self, address: &RuntimeTaskAddress) -> Result<Option<CloudContext>, String> {
        let request = self
            .client
            .get(format!("{}/runtime-tasks/cloud-context", self.base))
            .query(&[
                ("device_id", &address.device_id),
                ("task_id", &address.task_id),
            ]);
        let response = self.send(request).await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            let value = response.json::<Value>().await.map_err(|e| e.to_string())?;
            return if value["detail"] == "Cloud context not found" {
                Ok(None)
            } else {
                Err("Cannot verify the current cloud binding".into())
            };
        }
        let row = backend_json(response).await?;
        serde_json::from_value(row)
            .map(Some)
            .map_err(|e| e.to_string())
    }

    async fn bind(
        &self,
        address: &RuntimeTaskAddress,
        project: &str,
        item: &str,
        expected: &str,
    ) -> Result<Binding, String> {
        let url = format!("{}/loop-items/{}", self.base, encode_segment(item));
        let mut body = json!(address);
        body["expectedProjectId"] = json!(project);
        body["expectedBindingId"] = json!(expected);
        let request = self.client.post(format!("{url}/tasks")).json(&body);
        let row = backend_json(self.send(request).await?).await?;
        serde_json::from_value(row).map_err(|e| e.to_string())
    }

    async fn unlink(
        &self,
        address: &RuntimeTaskAddress,
        project: &str,
        item: &str,
        expected: Option<&str>,
    ) -> Result<reqwest::Response, String> {
        let mut body = json!(address);
        body["expectedProjectId"] = json!(project);
        if let Some(id) = expected {
            body["expectedBindingId"] = json!(id);
        }
        let request = self
            .client
            .delete(format!(
                "{}/loop-items/{}/tasks",
                self.base,
                encode_segment(item)
            ))
            .json(&body);
        self.send(request).await
    }

    async fn selection_after_unlink(
        &self,
        address: &RuntimeTaskAddress,
        expected: Option<&str>,
    ) -> Result<Option<Binding>, String> {
        let request = self
            .client
            .get(format!("{}/runtime-tasks/cloud-selection", self.base))
            .query(&[
                ("device_id", &address.device_id),
                ("task_id", &address.task_id),
            ]);
        let request = if let Some(id) = expected {
            request.query(&[("expected_binding_id", id)])
        } else {
            request
        };
        Self::selection_receipt(self.send(request).await?).await
    }

    async fn selection_receipt(response: reqwest::Response) -> Result<Option<Binding>, String> {
        let mut receipt = backend_json(response).await?;
        let next = receipt
            .get_mut("current")
            .ok_or("Missing cloud unlink receipt")?;
        serde_json::from_value(next.take()).map_err(|e| e.to_string())
    }
}

pub(super) fn updated_binding(context: &SpaceMcpRequestContext) -> Result<Change, String> {
    let Some(task) = &context.current_task else {
        return Ok(Change::Original);
    };
    task.linked
        .lock()
        .map(|value| value.change.clone())
        .map_err(|_| "Task binding unavailable".into())
}

pub(super) async fn read_context(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    linked: &Binding,
) -> Result<Value, String> {
    let task = context
        .current_task
        .as_ref()
        .ok_or("Missing conversation identity")?;
    let changed = "Task binding changed since linking. Check the current task before continuing.";
    let project = &linked.cloud_project_id;
    let item = linked.loop_item_id.as_deref();
    let (space, details) = if linked.local {
        task.local(runtime)?
            .filter(|b| b.id == linked.id)
            .ok_or(changed)?;
        let issue = runtime
            .get_task(project, item.ok_or(changed)?)
            .await
            .map_err(|e| e.to_string())?;
        (project_space_ref(runtime, context, project)?, json!(issue))
    } else {
        let row = Cloud::new(context)
            .await?
            .current(&task.address)
            .await?
            .filter(|row| {
                row.binding.id == linked.id
                    && row.binding.cloud_project_id == *project
                    && row.binding.loop_item_id == linked.loop_item_id
            })
            .ok_or(changed)?;
        if item.is_none() && row.loop_item.is_none() {
            return Ok(json!({"bound":false,"space_id":project,"item_id":null}));
        }
        (
            json!({"project_store":"backend","space_id":project}),
            row.loop_item.ok_or(changed)?,
        )
    };
    let item = item.ok_or(changed)?;
    if details["id"] != item {
        return Err(changed.into());
    }
    Ok(json!({"bound":true,"space_ref":space,"space_id":project,"item_id":item,"item":details}))
}

pub(super) fn result(value: Result<Value, String>) -> Value {
    match value {
        Ok(result) => text_result(result.to_string(), false),
        Err(message) => text_result(message, true),
    }
}

pub(super) async fn creation_result(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    project: Option<&str>,
    local: bool,
    mut issue: Value,
) -> Value {
    let link = async {
        let project = project.ok_or("Missing project ID")?;
        let item = issue["id"].as_str().ok_or("Missing created Issue ID")?;
        let space = if local {
            project_space_ref(runtime, context, project)?
        } else {
            json!({"project_store":"backend","space_id":project})
        };
        change(
            runtime,
            context,
            NAME,
            json!({"space":space,"item_id":item}),
        )
        .await
    }
    .await;
    let receipt = match link {
        Ok(value) => value,
        Err(error) => json!({"state":"failed","error":error,"created":true,"retry_tool":NAME}),
    };
    if let Some(fields) = issue.as_object_mut() {
        fields.insert("current_task_link".into(), receipt);
    } else {
        issue = json!({"issue":issue,"current_task_link":receipt});
    }
    result(Ok(issue))
}

pub(super) async fn change(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    // Include time queued behind another session in the project request budget.
    tokio::time::timeout(
        std::time::Duration::from_secs(45),
        change_inner(runtime, context, name, args),
    )
    .await
    .map_err(|_| "Issue link operation timed out. Check the current binding before retrying.")?
}

async fn change_inner(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    if !allowed(context) {
        return Err("scope_violation: linking requires a direct personal conversation".into());
    }
    let task = context
        .current_task
        .as_ref()
        .ok_or("Missing conversation identity")?;
    batch::validate(&DEFINITION["inputSchema"], &args)?;
    batch::authorize(runtime, context, &args, name).await?;
    let space = &args["space"];
    let project = string_argument(space, "space_id").map_err(|e| e.to_string())?;
    let item = string_argument(&args, "item_id").map_err(|e| e.to_string())?;
    let local = space["project_store"] == "local";
    if local
        && (project == DEFAULT_WORK_ITEM_PROJECT_ID || space["device_id"] != task.address.device_id)
    {
        return Err("Select a local project on the current task's device".into());
    }
    let changes = TaskChanges::for_task(task.identity())?;
    let mut pending = changes.gate.lock().await;
    let unlink = name == UNLINK;
    let owner = Arc::downgrade(&task.linked);
    let recovery = pending.as_ref().filter(|op| {
        unlink && !local && op.owner.ptr_eq(&owner) && op.project == project && op.item == item
    });
    let expected_delete = recovery.and_then(|op| op.expected.as_deref());
    let cloud = if local {
        None
    } else {
        Some(Cloud::new(context).await?)
    };
    let previous_local = task.local(runtime)?;
    let current = if let Some(client) = &cloud {
        if recovery.is_some() {
            client
                .selection_after_unlink(&task.address, expected_delete)
                .await?
        } else {
            match updated_binding(context)? {
                Change::Linked(row) if unlink && !row.local => Some(row),
                _ => client.current(&task.address).await?.map(|row| row.binding),
            }
        }
    } else {
        previous_local.clone()
    };
    let same = current
        .as_ref()
        .is_some_and(|b| b.cloud_project_id == project && b.loop_item_id.as_deref() == Some(item));
    let target_id = current.as_ref().filter(|_| same).map(|row| row.id.as_str());
    let retry_delete = expected_delete.is_some() && expected_delete == target_id;
    let next = if recovery.is_some() && !retry_delete {
        // The writer verified that the original binding no longer needs deletion.
        current
    } else if unlink {
        if let Some(client) = &cloud {
            // Pin the identity before sending, including cancellation at the outer timeout.
            if let Some(id) = target_id {
                *pending = Some(PendingUnlink {
                    owner: owner.clone(),
                    project: project.to_owned(),
                    item: item.to_owned(),
                    expected: Some(id.to_owned()),
                });
                task.linked
                    .lock()
                    .map_err(|_| "Task binding unavailable")?
                    .pending_restore = Some(changes.clone());
            }
            let response = client
                .unlink(&task.address, project, item, target_id)
                .await?;
            if target_id.is_some()
                && response.status().is_client_error()
                && response.status() != reqwest::StatusCode::REQUEST_TIMEOUT
            {
                *pending = None;
                task.linked
                    .lock()
                    .map_err(|_| "Task binding unavailable")?
                    .pending_restore = None;
            }
            Cloud::selection_receipt(response).await?
        } else {
            runtime
                .stand_in_store()
                .unlink_issue(
                    &task.address.device_id,
                    &task.address.task_id,
                    project,
                    item,
                )
                .map_err(|e| e.to_string())?;
            task.local(runtime)?
        }
    } else if same && local {
        current
    } else {
        let expected = current.as_ref().map_or("", |b| b.id.as_str());
        let binding = if let Some(client) = &cloud {
            client.bind(&task.address, project, item, expected).await?
        } else {
            let row = runtime
                .bind_task_if_current(
                    project,
                    Some(item),
                    task.address.clone(),
                    None,
                    Some(expected),
                )
                .await
                .map_err(|e| e.to_string())?;
            Binding {
                id: row.id,
                cloud_project_id: row.cloud_project_id,
                loop_item_id: row.loop_item_id,
                local: true,
            }
        };
        if binding.cloud_project_id != project || binding.loop_item_id.as_deref() != Some(item) {
            return Err("The stored Issue link did not match the requested target".into());
        }
        Some(binding)
    };
    let switching_store = !local && previous_local.is_some() && !unlink;
    let mut restoration_error = None;
    let surviving_local = if local {
        next.clone()
    } else if !unlink {
        runtime
            .stand_in_store()
            .suspend_local_issue(
                &task.address.device_id,
                &task.address.task_id,
                previous_local.as_ref().map(|row| row.id.as_str()),
            )
            .map_err(|e| format!("Cloud link saved but local selection changed: {e}"))?;
        None
    } else if next.is_none() {
        match runtime
            .stand_in_store()
            .resume_local_issue(&task.address.device_id, &task.address.task_id)
        {
            Ok(active) => active.map(|row| Binding {
                id: row.id,
                cloud_project_id: row.cloud_project_id,
                loop_item_id: row.loop_item_id,
                local: true,
            }),
            Err(error) => {
                // Commit the empty selection and notify the desktop before returning the failure.
                restoration_error = Some(error);
                None
            }
        }
    } else {
        task.local(runtime)?
    };
    let selection = {
        let mut selected = task.linked.lock().map_err(|_| "Task binding unavailable")?;
        *pending = restoration_error.as_ref().map(|_| PendingUnlink {
            owner,
            project: project.to_owned(),
            item: item.to_owned(),
            expected: None,
        });
        selected.pending_restore = pending.as_ref().map(|_| changes.clone());
        if !local {
            selected.fallback = next.map_or(Change::Cleared, Change::Linked);
        } else if unlink
            && matches!(selected.fallback, Change::Original)
            && context.bound_project_store.as_deref() != Some("backend")
            && context.grant().is_some_and(|grant| {
                grant.space_id.as_deref() == Some(project) && grant.item_id.as_deref() == Some(item)
            })
        {
            // Never revive a grant default that was itself unlinked.
            selected.fallback = Change::Cleared;
        }
        if !local || !unlink || same {
            selected.change = surviving_local
                .clone()
                .map_or_else(|| selected.fallback.clone(), Change::Linked);
        }
        surviving_local
            .map(Change::Linked)
            .unwrap_or_else(|| selected.change.clone())
    };
    if let Some(sender) = context
        .event_sender
        .as_ref()
        .filter(|_| unlink || !same || switching_store)
    {
        let selected_project = match selection {
            Change::Linked(row) => Some(json!({"projectId":row.cloud_project_id,
                "projectStore":if row.local {"local"} else {"backend"}})),
            Change::Original => context
                .grant()
                .and_then(|grant| grant.space_id.as_ref())
                .zip(context.bound_project_store.as_ref())
                .map(|(id, store)| json!({"projectId":id,"projectStore":store})),
            Change::Cleared => None,
        };
        let _ = sender.send(json!({
            "type":"event","event":if unlink {"project.task.unlinked"} else {"project.task.linked"},"payload":{
                "deviceId":task.address.device_id,"taskId":task.address.task_id,
                "projectId":project,"projectStore":space["project_store"],"itemId":item,
                "selectedProject":selected_project,"restorationFailed":restoration_error.is_some()
            }
        }));
    }
    if let Some(error) = restoration_error {
        return Err(format!("Cloud link removed but local selection could not be restored: {error}. Retry the same unlink to restore locally."));
    }
    Ok(
        json!({"state":if unlink {"unlinked"} else if same && !switching_store {"already_linked"} else {"linked"},"space":space,"item_id":item}),
    )
}
