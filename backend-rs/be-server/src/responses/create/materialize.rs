// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Compile direct local executor requests without persisting tasks or dispatching RPCs.
use super::{
    FastApiError, ModelSelection, StatusCode, bind_workspace, compile_execution,
    ensure_owned_device,
};
use crate::auth::ReadOnlyRuntimeAccount;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use wegent_execution_request::RequestServices;

#[path = "materialize_team.rs"]
mod team;

#[cfg(test)]
#[path = "materialize_tests.rs"]
mod tests;

#[derive(Deserialize)]
// RuntimeTaskCreateRequest ignores extra client hints. Only wegentTeamId selects a Team.
#[serde(rename_all = "camelCase")]
struct Intent {
    #[serde(default = "default_version", alias = "schema_version")]
    schema_version: u8,
    #[serde(default, alias = "compile_on_device")]
    compile_on_device: bool,
    runtime: String,
    #[serde(alias = "wegent_team_id")]
    wegent_team_id: Option<i64>,
    #[serde(alias = "project_id")]
    project_id: Option<i64>,
    #[serde(alias = "device_workspace_id")]
    device_workspace_id: Option<i64>,
    #[serde(alias = "cloud_project_id")]
    cloud_project_id: Option<String>,
    #[serde(alias = "project_space")]
    project_space: Option<ProjectSpace>,
    #[serde(alias = "device_id")]
    device_id: Option<String>,
    #[serde(alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(alias = "localTaskId", alias = "local_task_id")]
    task_id: Option<String>,
    message: String,
    title: Option<String>,
    #[serde(alias = "new_session")]
    new_session: Option<bool>,
    #[serde(alias = "client_user_message_id")]
    client_user_message_id: Option<String>,
    #[serde(alias = "model_type")]
    model_type: Option<String>,
    #[serde(alias = "model_id")]
    model_id: Option<String>,
    #[serde(alias = "model_selection")]
    model_selection: Option<Value>,
    #[serde(default, alias = "model_options")]
    model_options: Map<String, Value>,
    #[serde(alias = "force_start")]
    force_start: Option<bool>,
    ephemeral: Option<bool>,
    #[serde(alias = "project_instructions")]
    project_instructions: Option<String>,
    #[serde(alias = "standalone_chat_workspace")]
    standalone_chat_workspace: Option<bool>,
    #[serde(alias = "provider_instance_id")]
    provider_instance_id: Option<String>,
    #[serde(alias = "runtime_project_key")]
    runtime_project_key: Option<String>,
    #[serde(alias = "runtime_project_name")]
    runtime_project_name: Option<String>,
    #[serde(default, alias = "runtime_workspace_roots")]
    runtime_workspace_roots: Vec<String>,
    #[serde(alias = "runtime_executable_path")]
    runtime_executable_path: Option<String>,
    #[serde(alias = "runtime_permission_mode")]
    runtime_permission_mode: Option<String>,
    #[serde(default, alias = "attachment_ids")]
    attachment_ids: Vec<i64>,
    #[serde(default)]
    attachments: Vec<Map<String, Value>>,
    #[serde(default, alias = "additional_skills")]
    additional_skills: Vec<Value>,
    #[serde(default)]
    bot: Vec<Map<String, Value>>,
    #[serde(alias = "friendly_title")]
    friendly_title: Option<Map<String, Value>>,
    origin: Option<Map<String, Value>>,
    execution: Option<Map<String, Value>>,
    #[serde(alias = "project_plugins")]
    project_plugins: Option<Value>,
}

#[derive(Deserialize)]
struct ProjectSpace {
    #[serde(alias = "spaceId")]
    space_id: String,
    #[serde(alias = "itemId")]
    item_id: Option<String>,
    store: Option<String>,
}

fn default_version() -> u8 {
    1
}

fn invalid() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid direct runtime intent",
    )
}

fn bad_request(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, detail)
}

fn valid_provider(provider: &str) -> bool {
    (1..=64).contains(&provider.len())
        && provider
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

impl Intent {
    fn validate(&self) -> Result<(), FastApiError> {
        if !(1..=3).contains(&self.schema_version)
            || (self.compile_on_device && self.schema_version != 2)
            || self
                .wegent_team_id
                .is_some_and(|id| id < 1 || self.schema_version < 3)
            || self.project_id.is_some_and(|id| id < 1)
            || self.device_workspace_id.is_some_and(|id| id < 1)
            || self.cloud_project_id.as_deref() == Some("")
            || self.project_space.as_ref().is_some_and(|space| {
                space.space_id.is_empty()
                    || space.item_id.as_deref() == Some("")
                    || space
                        .store
                        .as_deref()
                        .is_some_and(|store| store != "backend")
            })
            || !matches!(self.runtime.as_str(), "codex" | "claude_code" | "acp")
            || self.message.is_empty()
            || self
                .provider_instance_id
                .as_deref()
                .is_some_and(|p| !valid_provider(p))
            || self.runtime_permission_mode.as_deref().is_some_and(|p| {
                !matches!(
                    p,
                    "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions"
                )
            })
        {
            return Err(invalid());
        }
        if let Some(plugins) = &self.project_plugins {
            crate::background_jobs::project::queue::validate_non_secret_plugins(plugins)
                .map_err(|_| invalid())?;
        }
        Ok(())
    }

    // A personal execution token must never stand in for an unverified project,
    // shared-agent, Team or delegated dispatch grant.
    fn normalize_project_space(&mut self) {
        let Some(space) = &self.project_space else {
            return;
        };
        let origin = self.origin.get_or_insert_with(Map::new);
        for key in [
            "project_store",
            "cloud_project_id",
            "loopItemId",
            "loop_item_id",
        ] {
            origin.remove(key);
        }
        origin.insert("projectStore".into(), json!("backend"));
        origin.insert("cloudProjectId".into(), json!(space.space_id));
        if let Some(id) = &space.item_id {
            origin.insert("loopItemId".into(), json!(id));
        }
        self.cloud_project_id = Some(space.space_id.clone());
    }

    async fn direct_workspace(
        &self,
        mysql: &MysqlService,
        user: i32,
    ) -> Result<Option<&str>, FastApiError> {
        if let Some(id) = self.project_id {
            #[derive(brz_mysql::FromMysqlRow)]
            struct Project {
                id: i64,
            }
            let project: Option<Project> = mysql.fetch_optional(
                "SELECT id FROM projects WHERE id = ? AND user_id = ? AND is_active = 1 AND client_origin = 'wework' LIMIT 1",
                (id, user),
            ).await.map_err(crate::loop_tasks::item_access::assignment_error)?;
            if project.is_none_or(|project| project.id != id) {
                return Err(FastApiError::not_found("Project not found"));
            }
            // The direct compiler has no verified project workspace binding.
            return Err(invalid());
        }
        if self.device_workspace_id.is_some() {
            return Err(invalid());
        }
        let path = self.workspace()?;
        let device = self.device_id.as_deref().unwrap_or_default().trim();
        if self.wegent_team_id.is_none() {
            ensure_owned_device(mysql, i64::from(user), device).await?;
        }
        let origin = self.origin.as_ref();
        let field = |camel: &str, snake: &str| {
            origin
                .and_then(|v| v.get(camel).or_else(|| v.get(snake)))
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
        };
        let origin_project = field("cloudProjectId", "cloud_project_id");
        if let Some(project) = self.cloud_project_id.as_deref().or(origin_project) {
            if origin_project.is_some_and(|id| id != project) {
                return Err(invalid());
            }
            wegent_runtime_work::require_project_execution(
                mysql,
                i64::from(user),
                project,
                field("loopItemId", "loop_item_id"),
            )
            .await?;
        } else if origin.is_some_and(delegated_origin) {
            return Err(FastApiError::forbidden(
                "Insufficient permission to execute in this project",
            ));
        }
        Ok(path)
    }

    fn provider(&self) -> Result<Option<&str>, FastApiError> {
        let provider = self.provider_instance_id.as_deref();
        if self.runtime != "acp" {
            return Ok(provider);
        }
        resolve_acp_provider(provider, &self.model_options).map(Some)
    }

    fn workspace(&self) -> Result<Option<&str>, FastApiError> {
        if self.device_id.as_ref().is_some_and(|id| !id.is_empty()) {
            if let Some(path) = self
                .workspace_path
                .as_deref()
                .filter(|p| !p.trim().is_empty())
            {
                let path = path.trim().trim_end_matches('/');
                return Ok(Some(if path.is_empty() { "/" } else { path }));
            }
            if self.standalone_chat_workspace == Some(true)
                || self
                    .runtime_project_key
                    .as_ref()
                    .is_some_and(|s| !s.is_empty())
                || self
                    .execution
                    .as_ref()
                    .and_then(|e| e.get("environment"))
                    .is_some_and(Value::is_object)
            {
                return Ok(None);
            }
        }
        Err(bad_request(
            "projectId + deviceWorkspaceId, deviceId + runtimeProjectKey, or deviceId + workspacePath is required",
        ))
    }

    fn title(&self) -> String {
        self.title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                self.message
                    .trim()
                    .lines()
                    .next()
                    .unwrap_or("Untitled runtime task")
                    .chars()
                    .take(80)
                    .collect()
            })
    }

    fn native_team_model(&self) -> Option<&str> {
        self.model_id.as_deref().filter(|name| {
            !name.is_empty()
                && self.wegent_team_id.is_some()
                && self.runtime == "codex"
                && self.model_type.as_deref() == Some("runtime")
        })
    }

    // Device-compiled native models keep their settings on the outer payload.
    fn cloud_model(&self) -> Result<Option<ModelSelection>, FastApiError> {
        let Some(name) = self.model_id.as_deref().filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let kind = self.model_type.as_deref();
        if self.compile_on_device && kind == Some("runtime") {
            return Ok(None);
        }
        let mut name = name;
        if self.runtime == "acp" {
            let provider =
                resolve_acp_provider(self.provider_instance_id.as_deref(), &self.model_options)?;
            match resolve_acp_model(provider, Some(name), kind, &self.model_options)? {
                AcpModelResolution::DelegatedCloud { model_id } => name = model_id,
                AcpModelResolution::Native { .. } | AcpModelResolution::None => return Ok(None),
            }
        }
        if !matches!(kind, Some("public" | "user" | "group")) {
            return Err(invalid());
        }
        let mut options = self.model_options.clone();
        let namespace = options
            .get("weworkCloudModelNamespace")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let owner = options
            .get("weworkCloudModelResourceUserId")
            .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
            .filter(|v| *v >= 0);
        let (Some(namespace), Some(owner)) = (namespace, owner) else {
            return Err(bad_request("Cloud model identity is incomplete"));
        };
        options.insert("weworkCloudModelNamespace".into(), json!(namespace));
        options.insert("weworkCloudModelResourceUserId".into(), json!(owner));
        Ok(Some(ModelSelection {
            model_name: name.into(),
            model_type: kind.unwrap().into(),
            options,
            from_persisted: false,
        }))
    }
}

pub(super) enum AcpModelResolution<'a> {
    None,
    Native {
        model_id: &'a str,
        provider: &'a str,
    },
    DelegatedCloud {
        model_id: &'a str,
    },
}

pub(super) fn resolve_acp_provider<'a>(
    provider: Option<&'a str>,
    options: &'a Map<String, Value>,
) -> Result<&'a str, FastApiError> {
    let provider = provider.filter(|p| !p.trim().is_empty());
    let option = options.get("providerInstanceId").filter(|v| !v.is_null());
    if provider.is_some() && option.is_some_and(|v| v.as_str() != provider) {
        return Err(bad_request("Conflicting ACP provider instance selections"));
    }
    provider
        .or_else(|| option.and_then(Value::as_str))
        .filter(|p| valid_provider(p))
        .ok_or_else(|| bad_request("ACP provider instance is required"))
}

pub(super) fn resolve_acp_model<'a>(
    provider: &'a str,
    model_id: Option<&'a str>,
    model_type: Option<&'a str>,
    options: &'a Map<String, Value>,
) -> Result<AcpModelResolution<'a>, FastApiError> {
    let delegated = (provider == "antigravity"
        && matches!(model_type, Some("public" | "user" | "group")))
    .then(|| {
        options
            .get("weworkAntigravityModel")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    })
    .flatten();
    if let Some(delegated_model) = delegated {
        return Ok(AcpModelResolution::DelegatedCloud {
            model_id: delegated_model,
        });
    }
    if !matches!(model_type, None | Some("runtime")) {
        return Err(bad_request(
            "ACP models must be selected from the target device instance",
        ));
    }
    if options
        .get("runnerModelProvider")
        .is_some_and(|p| !p.is_null() && p.as_str() != Some(provider))
    {
        return Err(bad_request(
            "ACP model does not belong to the selected instance",
        ));
    }
    let native_model_id = options
        .get("nativeModelId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| model_id.filter(|s| !s.is_empty()));
    Ok(match native_model_id {
        Some(model_id) => AcpModelResolution::Native { model_id, provider },
        None => AcpModelResolution::None,
    })
}

pub(super) fn delegated_origin(origin: &Map<String, Value>) -> bool {
    [
        "cloudProjectId",
        "cloud_project_id",
        "projectStore",
        "project_store",
        "loopItemId",
        "loop_item_id",
        "dispatchId",
        "dispatch_id",
        "dispatchRole",
        "dispatch_role",
        "managerAgentId",
        "manager_agent_id",
        "project_coordination",
        "dispatch_kind",
        "collaboration_dispatch_execution_id",
    ]
    .iter()
    .any(|key| origin.get(*key).is_some_and(|v| !v.is_null()))
        || matches!(
            origin.get("type").and_then(Value::as_str),
            Some(
                "connection_work"
                    | "dingtalk_work"
                    | "issue_dispatch"
                    | "project_coordinator"
                    | "stand_in_coordinator"
                    | "stand_in_schedule"
                    | "stand_in_task"
            )
        )
}

#[brz_http_server::post("/api/runtime-work/materialize")]
async fn materialize(
    #[inject(execution_requests)] state: &RequestServices,
    #[auth] user: ReadOnlyRuntimeAccount,
    body: Value,
) -> Result<Value, FastApiError> {
    let mut intent: Intent = serde_json::from_value(body).map_err(|_| invalid())?;
    intent.normalize_project_space();
    let team_id = intent.wegent_team_id;
    let mut response = compile(state, user.id, &intent, false).await?;
    // The source materialize route returns the resolved team as a separate
    // `runtimeHandle` member (omitted when there is no team).
    if let Some(team_id) = team_id {
        response["runtimeHandle"] = json!({"wegentTeam": {"id": team_id}});
    }
    Ok(response)
}
pub(super) async fn continue_team(
    state: &RequestServices,
    owner: i64,
    body: Value,
) -> Result<Value, FastApiError> {
    let mut intent: Intent = serde_json::from_value(body).map_err(|_| invalid())?;
    intent.normalize_project_space();
    let user = i32::try_from(owner).map_err(|_| invalid())?;
    let mut compiled = compile(state, user, &intent, false).await?;
    Ok(compiled["payload"]["executionRequest"].take())
}

async fn compile(
    state: &RequestServices,
    user: i32,
    intent: &Intent,
    personal: bool,
) -> Result<Value, FastApiError> {
    // FastAPI resolves get_runtime_account before checking required intent fields.

    intent.validate()?;
    let device = intent.device_id.as_deref().unwrap_or_default().trim();
    let owner = i64::from(user);
    let selection = wegent_runtime_work::optional_model_selection(intent.model_selection.as_ref())
        .map_err(|_| invalid())?;
    let workspace = intent.direct_workspace(&state.mysql, user).await?;
    if personal && intent.wegent_team_id.is_some() {
        ensure_owned_device(&state.mysql, owner, device).await?;
    }
    let provider = intent.provider()?;
    // Native model selection belongs to the outer intent. The executor
    // resolves its own provider settings when compiling on the device.
    let on_device = intent.compile_on_device && intent.model_type.as_deref() == Some("runtime");
    let empty = Map::new();
    let options = if on_device {
        &empty
    } else {
        &intent.model_options
    };
    let runner = options
        .get("runnerModelProvider")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let native = intent.native_team_model().filter(|_| !on_device);
    let model = if intent.runtime != "acp" && (runner.is_some() || native.is_some()) {
        Ok(None)
    } else {
        intent.cloud_model()
    };
    let cloud = model.as_ref().is_ok_and(Option::is_some);
    let title = intent.title();
    let (mut execution, shared) = if let Some(team_id) = intent.wegent_team_id {
        Box::pin(team::build(state, owner, team_id, intent, workspace, model)).await?
    } else {
        // Compilation resolves the execution account before rejecting an
        // incomplete cloud identity, independently of endpoint authentication.
        let account = super::user_row(&state.mysql, owner).await?;
        let model = model?;
        (
            compile_execution(
                state,
                account,
                intent.task_id.as_deref().unwrap_or_default(),
                device,
                &intent.message,
                &title,
                "",
                model.as_ref(),
                &intent.attachment_ids,
                personal,
            )
            .await?,
            false,
        )
    };
    if let Some(path) = workspace {
        let system = execution["system_prompt"].clone();
        bind_workspace(&mut execution, path, device);
        if intent.wegent_team_id.is_some() {
            execution["system_prompt"] = system;
        }
    }
    if intent
        .execution
        .as_ref()
        .and_then(|e| e.get("workspace"))
        .is_some_and(|w| w["source"] == "git_worktree")
    {
        execution["workspace_source"] = json!("git_worktree");
        execution["workspace"]["project"]["workspace_source"] = json!("git_worktree");
    }
    if runner.is_none()
        && let Some(name) = native
    {
        let options = Value::Object(intent.model_options.clone());
        let config = crate::responses::create::socket_runtime_model::runtime_config(
            state.resource_lookup(),
            (!shared).then_some(owner),
            name,
            Some(&options),
        )
        .await?;
        execution["model_config"] = Value::Object(config);
    }
    if cloud && intent.runtime == "claude_code" {
        execution["model_config"]["default_headers"]["X-Wegent-Upstream-Header-wecode-executor"] =
            json!("claude");
    }
    if intent.runtime == "acp" && !on_device {
        if let Some(instance) = provider
            && let AcpModelResolution::Native { model_id, provider } = resolve_acp_model(
                instance,
                intent.model_id.as_deref(),
                intent.model_type.as_deref(),
                options,
            )?
        {
            execution["model_config"] = json!({"model_id": model_id, "model_provider": provider});
        }
    } else if let Some(runner) = runner {
        execution["model_config"] = json!({"model_id": intent.model_id, "model_provider": runner});
    }
    apply_runtime_options(&mut execution, options)?;
    execution["client_user_message_id"] = json!(intent.client_user_message_id);
    execution["backend_url"] = json!(
        crate::config::env_or_dotenv("BACKEND_INTERNAL_URL")
            .unwrap_or_else(|| "http://localhost:8000".into())
    );
    execution["additional_context"] = json!({});
    execution["connector_authorization"] = json!([]);
    execution["legacy_session_fallback"] = json!(false);
    execution["new_session"] = json!(intent.new_session.unwrap_or(true));
    execution["client_user_message_id"] = json!(intent.client_user_message_id);
    execution["standalone_chat_workspace"] =
        json!(intent.standalone_chat_workspace.unwrap_or(false));
    execution["ephemeral"] = json!(intent.ephemeral.unwrap_or(false));
    execution["origin"] = json!(intent.origin);
    execution["runtime_project_key"] = json!(intent.runtime_project_key);
    execution["runtime_project_name"] = json!(intent.runtime_project_name);
    execution["runtime_workspace_roots"] = json!(intent.runtime_workspace_roots);
    execution["runtime_executable_path"] = json!(intent.runtime_executable_path);
    execution["claude_permission_mode"] = json!(intent.runtime_permission_mode);
    execution["preload_skills"] = json!(intent.additional_skills);
    if !shared && let Some(bot) = intent.bot.first() {
        execution["bot_name"] = json!(bot.get("name").and_then(Value::as_str).unwrap_or_default());
        execution["bot_namespace"] = json!(
            bot.get("namespace")
                .or_else(|| bot.get("bot_namespace"))
                .and_then(Value::as_str)
                .unwrap_or("wework")
        );
        execution["bot"] = json!(intent.bot);
    }
    let mut ids = brz_collections::BrzHashSet::new();
    let attachments = execution["attachments"]
        .as_array_mut()
        .ok_or_else(FastApiError::internal)?;
    ids.extend(attachments.iter().filter_map(|a| a["id"].as_i64()));
    for attachment in &intent.attachments {
        if attachment
            .get("id")
            .and_then(Value::as_i64)
            .is_none_or(|id| ids.insert(id))
        {
            attachments.push(Value::Object(attachment.clone()));
        }
    }
    let empty_plugins = json!([]);
    let plugins = intent.project_plugins.as_ref().unwrap_or(&empty_plugins);
    let mut seen = brz_collections::BrzHashSet::new();
    let plugin_ids: Vec<_> = plugins
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .filter_map(|p| p["id"].as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty() && seen.insert(*id))
        .collect();
    execution["project_plugin_ids"] = json!(plugin_ids);
    let prompt = intent
        .project_instructions
        .as_deref()
        .unwrap_or_default()
        .trim();
    if prompt.is_empty() && intent.wegent_team_id.is_none() {
        execution
            .as_object_mut()
            .ok_or_else(FastApiError::internal)?
            .remove("system_prompt");
    } else if !shared && intent.project_instructions.is_some() {
        execution["system_prompt"] = json!(prompt);
    }
    let runtime = if intent.wegent_team_id.is_some() && intent.runtime != "acp" {
        match execution["bot"][0]["shell_type"].as_str() {
            Some("Codex") => "codex",
            Some("ClaudeCode") => "claude_code",
            _ => &intent.runtime,
        }
    } else {
        intent.runtime.as_str()
    };
    let mut payload = json!({
        "schemaVersion":intent.schema_version.min(2),"runtime":runtime,"message":intent.message,
        "title":title,"workspacePath":workspace,"taskId":intent.task_id,
        "modelId":intent.model_id,"modelType":intent.model_type,"modelSelection":selection,
        "modelOptions":intent.model_options,"providerInstanceId":provider,
        "standaloneChatWorkspace":intent.standalone_chat_workspace,"clientUserMessageId":intent.client_user_message_id,
        "projectInstructions":intent.project_instructions,"ephemeral":intent.ephemeral,"forceStart":intent.force_start,
        "runtimeWorkspaceRoots":intent.runtime_workspace_roots,"projectPlugins":plugins,"additionalSkills":intent.additional_skills,
        "bot":intent.bot,"attachments":execution["attachments"],"origin":intent.origin,
        "runtimeProjectKey":intent.runtime_project_key,"runtimeProjectName":intent.runtime_project_name,
        "runtimeExecutablePath":intent.runtime_executable_path,"runtimePermissionMode":intent.runtime_permission_mode,
        "friendlyTitle":intent.friendly_title,"execution":intent.execution,
    });
    if let Some(selection) = payload["modelSelection"].as_object_mut() {
        selection.retain(|_, v| !v.is_null());
    }
    payload
        .as_object_mut()
        .ok_or_else(FastApiError::internal)?
        .retain(|_, v| !v.is_null());
    payload["executionRequest"] = execution;
    Ok(json!({"payload":payload}))
}

#[brz_http_server::post("/api/runtime-work/create")]
async fn create_runtime_task(
    #[inject(execution_requests)] state: &RequestServices,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    #[auth] user: ReadOnlyRuntimeAccount,
    #[header("x-wework-control-task")] control: Option<&str>,
    body: Value,
) -> Result<Value, FastApiError> {
    wegent_runtime_work::require_personal_control(
        &state.auth,
        user.id,
        user.via_device_key(),
        control,
    )?;
    let mut intent: Intent = serde_json::from_value(body).map_err(|_| invalid())?;
    intent.normalize_project_space();
    let device = intent.device_id.as_deref().unwrap_or_default().trim();
    let mut compiled = compile(state, user.id, &intent, true).await?;
    let mut payload = compiled["payload"].take();
    let fields = payload.as_object_mut().ok_or_else(FastApiError::internal)?;
    for key in [
        "bot",
        "runtimeWorkspaceRoots",
        "additionalSkills",
        "projectPlugins",
        "attachments",
        "modelOptions",
    ] {
        if fields.get(key).is_some_and(|v| {
            v.as_array().is_some_and(Vec::is_empty) || v.as_object().is_some_and(Map::is_empty)
        }) {
            fields.shift_remove(key);
        }
    }
    let runtime = payload["runtime"]
        .as_str()
        .unwrap_or(&intent.runtime)
        .to_owned();
    let method = if intent.compile_on_device {
        "runtime.tasks.create_from_intent"
    } else {
        "runtime.tasks.create"
    };
    let result = wegent_runtime_work::call_owned_runtime(
        &crate::runtime_work::request_services(
            &state.mysql,
            state.redis.as_ref(),
            &state.auth,
            socketio_rpc,
            socketio_redis.as_ref(),
        ),
        i64::from(user.id),
        device,
        method,
        payload,
        600,
        false,
        None,
    )
    .await
    .map_err(|e| match e {
        wegent_runtime_work::CallFailure::Rpc(error) => {
            FastApiError::detail(StatusCode::BAD_GATEWAY, error.message)
        }
        wegent_runtime_work::CallFailure::Internal => FastApiError::internal(),
    })?;
    let mut response = create_response(
        &result,
        device,
        &runtime,
        intent.workspace_path.as_deref().unwrap_or_default(),
    );
    bind_team(&mut response, intent.wegent_team_id);
    Ok(response)
}

fn bind_team(response: &mut Value, team: Option<i64>) {
    if let Some(id) = team {
        response["runtimeHandle"]["wegentTeam"] = json!({"id":id});
        if response["task"].is_object() {
            response["task"]["runtimeHandle"]["wegentTeam"] = json!({"id": id});
        }
    }
}

#[test]
fn create_preserves_returned_handle_and_sets_authorized_team() {
    let mut response = create_response(
        &json!({"taskId":"new","runtimeHandle":{"threadId":"value","wegentTeam":{"id":2}},
            "task":{"taskId":"new","runtimeHandle":{"wegentTeam":{"id":2}}},
            "status":"queued","queuePosition":2}),
        "device",
        "codex",
        "/workspace",
    );
    assert_eq!(response["task"]["taskId"], "new");
    assert_eq!(response["queuePosition"], 2);
    bind_team(&mut response, Some(7));
    assert_eq!(response["task"]["runtimeHandle"]["wegentTeam"]["id"], 7);
    assert_eq!(
        response["runtimeHandle"],
        json!({"threadId":"value","wegentTeam":{"id":7}})
    );
    let mut absent = json!({"runtimeHandle":null});
    bind_team(&mut absent, None);
    assert!(absent["runtimeHandle"].is_null());
    bind_team(&mut absent, Some(7));
    assert_eq!(absent["runtimeHandle"]["wegentTeam"]["id"], 7);
}

fn create_response(result: &Value, device: &str, runtime: &str, workspace: &str) -> Value {
    let failed = result["success"] == false;
    let pending = result["workspacePending"] == true;
    let value = |field: &str| result[field].as_str().filter(|s| !s.is_empty());
    let code = ["errorCode", "error_code", "code"]
        .into_iter()
        .find_map(|key| value(key).map(str::trim).filter(|s| !s.is_empty()));
    let handle = result
        .get("runtimeHandle")
        .or_else(|| result.get("runtime_handle"))
        .filter(|v| v.is_object());
    let error = value("error").or_else(|| failed.then_some("Runtime task creation failed"));
    let accepted = !failed && result.get("accepted").is_none_or(|v| v == true);
    let task_id = value("taskId").unwrap_or_default();
    let task = result
        .get("task")
        .filter(|task| accepted && !task_id.is_empty() && task["taskId"] == task_id);
    json!({
        "accepted": accepted, "deviceId":value("deviceId").unwrap_or(device),
        "taskId":task_id, "task":task,
        "workspacePath":if pending { "" } else { value("workspacePath").unwrap_or(workspace) },
        "workspacePending":pending&&!failed, "runtime":value("runtime").unwrap_or(runtime),
        "runtimeHandle":handle, "status":result.get("status"), "queuePosition":result.get("queuePosition"),
        "error":error,"errorCode":code
    })
}

#[test]
fn pending_workspace_is_not_replaced_with_the_parent_path() {
    let reply = create_response(
        &json!({"workspacePending":true,"taskId":"new"}),
        "device",
        "codex",
        "/parent",
    );
    assert_eq!(reply["workspacePath"], "");
    assert_eq!(reply["workspacePending"], true);
}

pub(super) fn apply_runtime_options(
    execution: &mut Value,
    options: &Map<String, Value>,
) -> Result<(), FastApiError> {
    if let Some(reasoning) = crate::responses::create::wework::models::merged_reasoning(
        &execution["model_config"],
        options,
    ) {
        execution["model_config"]["reasoning"] = reasoning.clone();
        execution["reasoning_config"] = reasoning;
    }
    let speed = options
        .get("speed")
        .or_else(|| options.get("service_tier"))
        .and_then(|v| {
            v.as_str().or_else(|| {
                ["value", "speed", "service_tier"]
                    .into_iter()
                    .find_map(|k| v[k].as_str())
            })
        });
    match speed.map(str::trim) {
        Some("fast" | "priority" | "快速" | "运行快速") => {
            execution["model_config"]["service_tier"] = json!("priority")
        }
        Some("standard" | "default" | "普通" | "标准" | "运行标准") => {
            execution["model_config"]["service_tier"] = json!("default")
        }
        _ => {}
    }
    if let Some(mode) = options
        .get("permissionMode")
        .or_else(|| options.get("permission_mode"))
        .and_then(Value::as_str)
    {
        execution["runtime_permission_profile"] = json!(match mode {
            "read-only" => ":read-only",
            "workspace-write" => ":workspace",
            "full-access" => ":danger-full-access",
            _ => return Err(bad_request("Invalid runtime permission mode")),
        });
    }
    Ok(())
}

#[test]
fn native_runtime_options_do_not_require_cloud_credentials() {
    let mut execution = json!({"model_config":{"model":"openai"}});
    let opts = json!({"reasoning":"low","speed":"standard","permissionMode":"read-only"});
    apply_runtime_options(&mut execution, opts.as_object().unwrap()).unwrap();
    assert_eq!(execution["model_config"]["service_tier"], "default");
    assert_eq!(execution["reasoning_config"]["effort"], "low");
    assert_eq!(execution["runtime_permission_profile"], ":read-only");
    assert!(execution["model_config"].get("api_key").is_none());
}

#[test]
fn runtime_reasoning_preserves_unselected_model_defaults() {
    for defaults in [
        json!({"effort":"low","summary":"detailed"}),
        json!({"reasoning":{"summary":"detailed","effort":"low"}}),
    ] {
        let mut execution = json!({"model_config":{"reasoning":defaults}});
        apply_runtime_options(&mut execution, &Map::new()).unwrap();
        assert_eq!(
            execution["reasoning_config"],
            json!({"effort":"low","summary":"detailed"})
        );
        let options = json!({"reasoning":"high"});
        apply_runtime_options(&mut execution, options.as_object().unwrap()).unwrap();
        assert_eq!(
            execution["reasoning_config"],
            json!({"effort":"high","summary":"detailed"})
        );
        assert_eq!(
            execution["model_config"]["reasoning"],
            execution["reasoning_config"]
        );
    }
}
